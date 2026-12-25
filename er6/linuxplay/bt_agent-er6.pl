#!/usr/bin/perl
# bt_agent-er6.pl —— ER6 蓝牙配对代理（用户态 HCI 事件应答）
# Only serve the selected phone. Never modify system pairing databases.
umask 0077;
my $target = uc(shift @ARGV || '');
die "invalid target" unless $target =~ /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/;
$| = 1;

my $LOG = '/tmp/agent.log';
open(my $L, '>>', $LOG);
{ my $old = select($L); $| = 1; select($old); }
sub lg { print $L sprintf("[%s] %s\n", scalar(localtime), join('', @_)); }

# 内核 hci0 路线: AF_BLUETOOTH HCI raw socket (patchram 修复后 hci0 可 UP)
socket(my $s, 31, 3, 1) or die "socket:$!";
my $ok = bind($s, pack("SSS", 31, 0, 0)) || bind($s, pack("SS", 31, 0));
unless ($ok) { lg("bind failed: $!"); die "bind:$!"; }
setsockopt($s, 0, 2, pack("LLLSx2", 0x10, 0xffffffff, 0xffffffff, 0))
    or lg("setsockopt warn: $!");
lg("agent up pid=$$");

my %KEY;
my %NAME;
my $KEYDB = '/data/linuxplay/keys.db';   # 自有格式: MAC KEY TYPE 每行一条

# 本机 BT 地址(hci0 起了读 sysfs, 没起兜底出厂地址)
sub local_addr {
    my $ad = '';
    if (open(my $f, '<', '/sys/class/bluetooth/hci0/address')) {
        $ad = <$f>; chomp $ad; $ad =~ s/\s+//g; close($f);
    }
    if ($ad eq '' || $ad eq '00:00:00:00:00:00') {
        if (open(my $f, '<', '/keyinfo/bt/bluesdk/saic_addr.txt')) {
            $ad = <$f>; close($f);
            $ad =~ s/[^0-9A-Fa-f:]//g;   # 文件带 NUL 结尾
        }
    }
    return uc($ad);
}
my $LOCAL = local_addr();
lg("local adapter = $LOCAL");

# 1) 自有 keys.db
if (open(my $fh, '<', $KEYDB)) {
    while (my $l = <$fh>) {
        next unless $l =~ /^([0-9A-F:]{17})\s+([0-9A-F]{32})\s+(\d+)/i;
        $KEY{uc($1)} = uc($2);
        lg("loaded key from keys.db: $1");
    }
    close($fh);
}
# 2) BlueZ4 linkkeys: "<MAC> <32hex> <type> <pinlen>"
if ($LOCAL ne '' && open(my $fh, '<', "/var/lib/bluetooth/$LOCAL/linkkeys")) {
    while (my $l = <$fh>) {
        next unless $l =~ /^([0-9A-F:]{17})\s+([0-9A-F]{32})/i;
        my $m = uc($1);
        next if exists $KEY{$m};
        $KEY{$m} = uc($2);
        lg("loaded key from BlueZ4 linkkeys: $m");
    }
    close($fh);
}
# 3) BlueZ5 info 目录(如有)
if ($LOCAL ne '' && opendir(my $dh, "/var/lib/bluetooth/$LOCAL")) {
    my @subs = grep { /^[0-9A-F:]{17}$/i } readdir($dh);
    closedir $dh;
    for my $s (@subs) {
        my $f = "/var/lib/bluetooth/$LOCAL/$s/info";
        my ($m) = $f =~ m{/([0-9A-F:]{17})/info$}i;
        next unless $m;
        $m = uc($m);
        next if exists $KEY{$m};
        next unless open(my $fh, '<', $f);
        my $txt = do { local $/; <$fh> };
        close($fh);
        if ($txt =~ /Key=([0-9A-Fa-f]{32})/) {
            $KEY{$m} = uc($1);
            lg("loaded key from BlueZ5 info: $m");
        }
    }
}

sub sendcmd {
    my ($op, $par) = @_;
    syswrite($s, pack("CvC", 0x01, $op, length($par)) . $par);
}

sub addr_str {
    my $b = shift;
    return join(':', map { sprintf('%02X', $_) } reverse unpack("C6", $b));
}

while (1) {
    my $buf;
    my $n = sysread($s, $buf, 300);
    die "HCI closed" unless defined $n && $n > 0;
    my ($t, $ev, $len) = unpack("C3", $buf);
    next unless $t == 4;
    my $d = substr($buf, 3, $len);
    my $ab = substr($d, 0, 6);
    next if length($d) < 6;
    my $mac = addr_str($ab);
    next unless $mac eq $target;

    if ($ev == 0x31) {                          # IO Capability Request (HCI 0x31)
        lg("IOcapReq $mac -> NoInputNoOutput");
        sendcmd(0x042b, $ab . pack("C3", 0x03, 0x00, 0x01));   # IO Cap Req Reply 0x042B
    }
    elsif ($ev == 0x33) {                       # User Confirmation Request (HCI 0x33)
        lg("UserConfirm $mac -> auto accept");
        sendcmd(0x042c, $ab);                                  # User Confirm Reply 0x042C
    }
    elsif ($ev == 0x34) {                       # User Passkey Request (HCI 0x34)
        lg("PasskeyReq $mac -> negative");
        sendcmd(0x042f, $ab);                                  # User Passkey NEGATIVE Reply 0x042F
    }
    elsif ($ev == 0x16) {                       # PIN Code Request (legacy pairing)
        lg("PINreq $mac -> negative (no legacy PIN)");
        sendcmd(0x040e, $ab);                                  # PIN Code Req Negative Reply 0x040E
    }
    elsif ($ev == 0x17) {                       # Link Key Request
        if (exists $KEY{$mac}) {
            lg("LinkKeyReq $mac HIT");
            sendcmd(0x040b, $ab . pack("H*", $KEY{$mac}));
        } else {
            lg("LinkKeyReq $mac MISS -> negative");
            sendcmd(0x040c, $ab);
        }
    }
    elsif ($ev == 0x18 && length($d) >= 23) {
        # 新配对密钥: 内存 + 重写 keys.db(先删该 MAC 旧条目, 防重复覆盖错密钥)。
        # 不碰原厂 /keyinfo 配对库。
        my $nk = uc(unpack("H*", substr($d, 6, 16)));
        $KEY{$mac} = $nk;
        my @lines;
        if (open(my $rf, '<', $KEYDB)) {
            while (my $l = <$rf>) { push @lines, $l unless $l =~ /^\Q$mac\E\s/; }
            close($rf);
        }
        push @lines, "$mac $nk 4\n";   # type 4 = SSP unauthenticated combo key
        if (open(my $kf, '>', $KEYDB)) {
            print $kf @lines;
            close($kf);
            lg("session pairing updated + persisted to keys.db (dedup)");
        } else {
            lg("session pairing updated (memory only, persist failed: $!)");
        }
    }
}
