#!/usr/bin/perl
# linux-platform.pl v2 —— 车机 LinuxPlay 蓝牙桥
# 车机内核 3.14 被厂商裁掉了 RFCOMM，BlueZ 的本地 SDP 注册也是坏的，
# 所以这里在用户态把 SDP 服务器 + RFCOMM 服务端整个接管：
#   list                 枚举已配对设备（给引擎 nativeList）
#   bluetooth <MAC>      引擎调用：做 RFCOMM 服务端等手机连入，失败回退主动连手机
#   sdpd                 常驻 SDP 服务器（PSM 1，需先停 bluetoothd）

my $mode = shift @ARGV;

my $AF_BT      = 31;
my $SEQPACKET  = 5;
my $STREAM     = 1;
my $L2CAP      = 0;
my $PSM_SDP    = 1;
my $PSM_RFCOMM = 3;
my $CHANNEL    = 3;          # 广播给 iPhone 的 RFCOMM 通道号

$| = 1;
open(my $LOG, '>>', '/tmp/bridge.log');
if ($LOG) { my $old = select($LOG); $| = 1; select($old); }
sub plog { return unless $LOG; print $LOG sprintf("[%s] %s\n", scalar(localtime), join(' ', @_)); }

# ---------- CRC-8 (reversed, poly 0x07) ----------
my @T;
for my $i (0 .. 255) {
    my $c = $i;
    for (1 .. 8) { $c = ($c & 1) ? (($c >> 1) ^ 0xE0) : ($c >> 1); }
    $T[$i] = $c & 0xff;
}
sub cmid { return $T[ $T[ 0xff ^ $_[0] ] ^ $_[1] ]; }
sub fcs2 { return (0xff - cmid($_[0], $_[1])) & 0xff; }
sub fcs3 { return (0xff - $T[ cmid($_[0], $_[1]) ^ $_[2] ]) & 0xff; }
sub ADDR { return ((((($_[1] & 0x3f) << 2) | ($_[0] << 1) | 1)) & 0xff); }
sub LEN8 { return ((($_[0] << 1) | 1) & 0xff); }

sub ctrl_frame {
    my ($cr, $dlci, $ctrl) = @_;
    my $a = ADDR($cr, $dlci);
    my $l = LEN8(0);
    return pack("C4", $a, $ctrl, $l, fcs3($a, $ctrl, $l));
}

sub mcc_frame {
    my ($cr_addr, $cr_mcc, $type, $data) = @_;
    my $a  = ADDR($cr_addr, 0);
    my $c  = 0xEF;
    my $mo = ((($type << 2) | ($cr_mcc << 1) | 1) & 0xff);
    my $pay = pack("C2", $mo, LEN8(length($data))) . $data;
    return pack("C3", $a, $c, LEN8(length($pay))) . $pay . pack("C", fcs2($a, $c));
}

sub uih_data {
    my ($dlci, $data, $cr) = @_;
    $cr = 1 unless defined $cr;
    my $a = ADDR($cr, $dlci);
    my $c = 0xEF;
    my $n = length($data);
    my $hdr;
    if ($n > 127) {
        $hdr = pack("C4", $a, $c, ((($n << 1) & 0xfe) & 0xff), ((($n >> 7) << 1) | 1));
    } else {
        $hdr = pack("C3", $a, $c, LEN8($n));
    }
    return $hdr . $data . pack("C", fcs2($a, $c));
}

sub read_sock {
    my ($s, $timeout) = @_;
    my $rin = ''; vec($rin, fileno($s), 1) = 1;
    return undef unless select(my $rout = $rin, undef, undef, $timeout);
    my $b = ''; my $n = sysread($s, $b, 4096);
    return undef unless defined $n && $n > 0;
    return $b;
}

# ---------- mode: list ----------
if ($mode eq 'list') {
    my $addr = '';
    if (open(my $fh, '<', '/sys/class/bluetooth/hci0/address')) {
        $addr = <$fh>; chomp $addr; $addr =~ s/\s+//g; close($fh);
    }
    $addr = uc($addr || '');
    my @devs;
    my $names = "/var/lib/bluetooth/$addr/names";
    if ($addr ne '' && open(my $fh, '<', $names)) {
        while (my $line = <$fh>) {
            chomp $line;
            next unless $line =~ /^([0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5})\s+(.*)$/;
            my $m = uc($1);
            my $s = $3;
            $s =~ s/([\\"])/\\$1/g;
            push @devs, '{"address":"' . $m . '","name":"' . $s . '"}';
        }
        close($fh);
    }
    print '{"adapter":"' . $addr . '","devices":[' . join(',', @devs) . "]}\n";
    exit 0;
}

# ---------- SDP 记录 ----------
my $svc_uuid = pack("H*", "00000000decafadedecadeafdecacaff");

sub sdp_attrs {
    my $a1 = pack("C2", 0x35, 0x11) . pack("C", 0x1C) . $svc_uuid;
    my $a4 = pack("C2", 0x35, 0x0C)
           . pack("C3", 0x35, 0x03, 0x19) . pack("n", 0x0100)
           . pack("C3", 0x35, 0x05, 0x19) . pack("n", 0x0003) . pack("C2", 0x08, $CHANNEL);
    my $a5 = pack("C3", 0x35, 0x03, 0x19) . pack("n", 0x1002);
    my $a9 = pack("C2", 0x35, 0x16) . pack("C2", 0x35, 0x14)
           . pack("C", 0x1C) . $svc_uuid . pack("C3", 0x09, 0x01, 0x03);
    my $nm = "LinuxPlay";
    my @attrs = (
        [0x0000, pack("C N", 0x0A, 0x00010000)],
        [0x0001, $a1],
        [0x0004, $a4],
        [0x0005, $a5],
        [0x0009, $a9],
        [0x0100, pack("C2", 0x25, length($nm)) . $nm],
    );
    return @attrs;
}
my @SDP_ATTRS = sdp_attrs();

sub seq8 { my $c = shift; return pack("C2", 0x35, length($c)) . $c; }

# 属性列表：每条 [09][attrId:2][值元素]，不带外层 SEQ（由调用方包裹）
sub sdp_blob {
    my $out = '';
    for my $a (@SDP_ATTRS) { $out .= pack("C n", 0x09, $a->[0]) . $a->[1]; }
    return $out;
}

# 解析 SDP 数据元素总长度（用于跳过搜索模式）
sub de_size {
    my ($p, $off) = @_;
    my $dtd = ord(substr($p, $off, 1));
    my $type = $dtd & 0xF8;
    my $lsb  = $dtd & 0x07;
    my $hlen;
    if    ($lsb == 5) { $hlen = 1; }
    elsif ($lsb == 6) { $hlen = 2; }
    elsif ($lsb == 7) { $hlen = 4; }
    else { return 1 + $lsb; }             # 定长类型：长度就在低 3 位
    my $len = 0;
    if    ($hlen == 1) { $len = ord(substr($p, $off + 1, 1)); }
    elsif ($hlen == 2) { $len = unpack("n", substr($p, $off + 1, 2)); }
    else               { $len = unpack("N", substr($p, $off + 1, 4)); }
    return 1 + $hlen + $len;
}

sub sdp_handle {
    my ($c) = @_;
    my $n = 0;
    while (1) {
        my $req = read_sock($c, 6);
        last unless defined $req && length($req) >= 5;
        my ($id, $tid, $plen) = unpack("C n n", substr($req, 0, 5));
        my $params = substr($req, 5, $plen);
        my $rsp = '';
        my $blob = sdp_blob();
        if ($id == 0x02) {                                  # ServiceSearchRequest
            # 按“搜索结果是否覆盖本记录”判断：caff / L2CAP(0x0100) / RFCOMM(0x0003) / 浏览组(0x1002)
            my $hit = ($params =~ /\xde\xca\xfa\xde\xde\xca\xde\xaf\xde\xca\xca\xff/)
                   || ($params =~ /\x19\x01\x00/)
                   || ($params =~ /\x19\x00\x03/)
                   || ($params =~ /\x19\x10\x02/);
            my $p = $hit
                  ? (pack("n n", 1, 1) . pack("N", 0x00010000) . pack("C", 0))
                  : (pack("n n", 0, 0) . pack("C", 0));
            $rsp = pack("C n n", 0x03, $tid, length($p)) . $p;
        } elsif ($id == 0x04) {                             # ServiceAttributeRequest
            my $des = seq8($blob);                          # AttributeList = SEQ{attrs}
            my $p = pack("n", length($des)) . $des . pack("C", 0);
            $rsp = pack("C n n", 0x05, $tid, length($p)) . $p;
        } elsif ($id == 0x06) {                             # ServiceSearchAttributeRequest
            my $des = seq8(seq8($blob));                    # SEQ{ SEQ{attrs} }
            my $p = pack("n", length($des)) . $des . pack("C", 0);
            $rsp = pack("C n n", 0x07, $tid, length($p)) . $p;
        } else {
            my $p = pack("n", 0x0003) . pack("C", 0);       # SDP_INVALID_SYNTAX
            $rsp = pack("C n n", 0x01, $tid, length($p)) . $p;
        }
        plog(sprintf("SDP req id=0x%02x tid=%d plen=%d -> rsp len=%d", $id, $tid, $plen, length($rsp)));
        syswrite($c, $rsp);
        $n++;
        last if $n > 200;
    }
    close($c);
}

sub l2cap_listen {
    my ($psm) = @_;
    socket(my $s, $AF_BT, $SEQPACKET, $L2CAP) or return undef;
    my $sa = pack("S S a6 S C x", $AF_BT, $psm, "\x00" x 6, 0, 0);
    unless (bind($s, $sa)) { close($s); return undef; }
    listen($s, 2) or do { close($s); return undef; };
    return $s;
}

# ---------- mode: sdptest（离线自检：生成一条应答并输出十六进制）----------
if ($mode eq 'sdptest') {
    my $blob = sdp_blob();
    my $des  = seq8(seq8($blob));
    my $p    = pack("n", length($des)) . $des . pack("C", 0);
    my $rsp  = pack("C n n", 0x07, 0x0001, length($p)) . $p;
    print "blob_len=" . length($blob) . " des_len=" . length($des) . " pdu_len=" . length($rsp) . "\n";
    print unpack("H*", $rsp), "\n";
    exit 0;
}

# ---------- mode: sdpd ----------
if ($mode eq 'sdpd') {
    my $srv = l2cap_listen($PSM_SDP);
    unless ($srv) { print STDERR "SDP bind PSM 1 failed: $!\n"; exit 1; }
    plog("sdpd listening on PSM 1");
    print "sdpd ready\n";
    while (1) {
        my $c = accept(my $cli, $srv);
        if ($c) { sdp_handle($cli); }
        else { select(undef, undef, undef, 0.2); }
    }
}

# ---------- mode: bluetooth <MAC> ----------
if ($mode ne 'bluetooth') {
    print STDERR "Linux蓝牙桥接失败：参数无效\n";
    exit 1;
}

my $mac = uc($ARGV[0] || '');
unless ($mac =~ /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/) {
    print STDERR "Linux蓝牙桥接失败：蓝牙地址格式无效\n";
    exit 1;
}
my $ba = pack("C6", reverse map { hex } split /:/, $mac);

# ===== 主路径：RFCOMM 服务端（iPhone 主动连入）=====
# iOS 作为 initiator：SABM(0) -> PN(DLCI) -> SABM(DLCI) -> MSC -> 数据
# MCC 类型字节按 TS07.10 = (octet>>2)&0x3F，C/R 在 bit1。
# iOS 对 PN 应答的 C/R 匹配是回显式（UA 实测回显），故轮换多种应答形式自动寻找可用组合。
my $PNVAR = '/data/linuxplay/pnvar.txt';

# a=地址C/R位 m=类型字节C/R位 mtu=我方声称最大帧 d=PN里的dlci字段(1=对端请求值)
my @PN_VARIANTS = (
    { a=>0, m=>0, mtu=>666,  d=>1, name=>'std   addr01/mcc81 mtu666'  },
    { a=>1, m=>0, mtu=>666,  d=>1, name=>'addr03/mcc81 mtu666'        },
    { a=>0, m=>1, mtu=>666,  d=>1, name=>'addr01/mcc83 mtu666'        },
    { a=>1, m=>1, mtu=>666,  d=>1, name=>'echo  addr03/mcc83 mtu666'  },
    { a=>0, m=>0, mtu=>1013, d=>1, name=>'std   addr01/mcc81 mtu1013' },
);

our $PINNED = 0;
sub load_variant {
    my $i = 0;
    if (open(my $fh, '<', $PNVAR)) {
        my $l = <$fh>; close($fh);
        if (defined $l && $l =~ /^!(\d+)/) { $PINNED = 1; $i = int($1); }
        elsif (defined $l && $l =~ /^(\d+)/) { $i = int($1); }
    }
    $i = $i % scalar(@PN_VARIANTS);
    return ($i, $PN_VARIANTS[$i]);
}
sub save_variant {
    my ($i) = @_;
    return if $PINNED;
    if (open(my $fh, '>', $PNVAR)) { print $fh ($i % scalar(@PN_VARIANTS)); close($fh); }
}

sub rfcomm_session {
    my ($sock) = @_;
    my $inbuf = '';
    my $dlci  = 0;
    my $mtu   = 666;
    my $established = 0;
    my $stdin_open  = 1;
    my $alive = 1;
    my $pn_payload  = '';
    my $pn_sent_at  = 0;
    my $pn_wait     = 0;      # 1 = 已回 PN，等对方 SABM(DLCI)
    my ($vi, $v)    = load_variant();
    my $vname       = $v->{name};
    plog("PNVARIANT#$vi $vname");

    while ($alive) {
        my $rin = '';
        vec($rin, fileno($sock), 1) = 1;
        vec($rin, fileno(STDIN), 1) = 1 if $stdin_open;
        my $rout = $rin;
        my $rs = select($rout, undef, undef, 0.5);
        if (!defined $rs) { next; }

        # ---- 引擎 -> 手机 ----
        if ($stdin_open && vec($rout, fileno(STDIN), 1)) {
            my $d = '';
            my $k = sysread(STDIN, $d, 2048);
            if (!defined $k || $k <= 0) {
                $stdin_open = 0;
                plog("stdin closed (engine gone)");
            } elsif ($established && $dlci) {
                my $b = $d;
                my $chunk = 120;
                while (length($b) > 0) {
                    my $part = substr($b, 0, $chunk);
                    substr($b, 0, $chunk) = '';
                    syswrite($sock, uih_data($dlci, $part, 0));
                }
                plog("TX->phone " . length($d) . "B dlci=$dlci " . unpack('H*', substr($d, 0, 12)));
            }
        }

        # ---- 手机 -> 引擎 ----
        if (vec($rout, fileno($sock), 1)) {
            my $nb = '';
            my $kn = sysread($sock, $nb, 4096);
            if (!defined $kn || $kn <= 0) { plog("socket closed by peer"); $alive = 0; last; }
            if ($kn > 0) { plog("RAW ${kn}B " . unpack('H*', substr($nb, 0, 32))); }
            $inbuf .= $nb;

            while ($alive && length($inbuf) >= 3) {
                my $a  = ord(substr($inbuf, 0, 1));
                my $c  = ord(substr($inbuf, 1, 1));
                my $type = $c & 0xEF;
                if (($a & 1) == 0 || ($type != 0x2F && $type != 0x0F && $type != 0x63 && $type != 0x53 && $type != 0x43 && $type != 0xEF)) {
                    plog(sprintf("RESYNC drop byte 0x%02x (next=0x%02x)", $a, $c));
                    substr($inbuf, 0, 1) = '';
                    next;
                }
                my $l0 = ord(substr($inbuf, 2, 1));
                my ($len, $hlen);
                if ($l0 & 1) { $len = $l0 >> 1; $hlen = 3; }
                else {
                    last if length($inbuf) < 4;
                    my $l1 = ord(substr($inbuf, 3, 1));
                    $len  = ($l1 << 7) | ($l0 >> 1);
                    $hlen = 4;
                }
                last if length($inbuf) < $hlen + $len + 1;
                my $body = substr($inbuf, $hlen, $len);
                my $raw  = substr($inbuf, 0, $hlen + $len + 1);
                substr($inbuf, 0, $hlen + $len + 1) = '';

                my $d    = $a >> 2;
                plog(sprintf("RX type=0x%02x dlci=%d len=%d %s", $type, $d, $len, unpack('H*', substr($raw, 0, 24))));

                if ($type == 0x2F || $type == 0x0F) {           # SABM -> UA（任意 DLCI 都应答）
                    syswrite($sock, pack("C4", $a, 0x73, 0x01, fcs3($a, 0x73, 0x01)));
                    plog("SABM dlci=$d -> UA");
                    if ($d && $d == $dlci) {
                        $established = 1; $pn_wait = 0;
                        plog("*** PNVARIANT#$vi WORKS ($vname) dlci=$d ***");
                        save_variant($vi);
                        syswrite($sock, mcc_frame(0, 1, 0x38, pack("C2", (($d << 2) | 3), 0x8D)));
                        plog(sprintf("TX MSC cmd dlci=%d (byte=0x%02x) sig=0x8d (port ready)", $d, (($d << 2) | 3)));
                    }
                } elsif ($type == 0x63 || $type == 0x53) {      # DM/DISC -> UA
                    syswrite($sock, pack("C4", $a, 0x73, 0x01, fcs3($a, 0x73, 0x01)));
                    plog(sprintf("DM/DISC dlci=%d (ctrl=0x%02x) -> UA", $d, $c));
                } elsif ($type == 0x43) {                     # DISC -> UA 并退出
                    syswrite($sock, pack("C4", $a, 0x73, 0x01, fcs3($a, 0x73, 0x01)));
                    plog("DISC dlci=$d -> UA, closing (variant #$vi 被拒)");
                    if ($pn_wait) { save_variant($vi + 1); plog("next variant -> #" . (($vi + 1) % scalar(@PN_VARIANTS))); }
                    $alive = 0; last;
                } elsif ($type == 0xEF) {                     # UIH
                    if ($d == $dlci && $dlci && $len == 0 && ($c & 0x10)) {
                        my $a_cr = ADDR(0, $dlci);
                        syswrite($sock, pack("C5", $a_cr, 0xFF, 0x01, 0x0F, fcs2($a_cr, 0xFF)));
                        plog("RX credit-UIH dlci=$d -> granted 15 credits");
                    }
                    if ($d == 0 && $len >= 2) {               # MCC
                        my $mo = ord(substr($body, 0, 1));
                        my $mt = ($mo >> 2) & 0x3F;
                        my $mn = ord(substr($body, 1, 1)) >> 1;
                        my $md = substr($body, 2, $mn);

                        if ($mt == 0x20) {                    # PN
                            my $pdlci = ord(substr($md, 0, 1));
                            my $flow  = ord(substr($md, 1, 1)) & 0xF0;
                            my $ack   = length($md) >= 4 ? ord(substr($md, 3, 1)) : 0;
                            my $pmtu  = length($md) >= 6 ? unpack("v", substr($md, 4, 2)) : 666;
                            $dlci = $pdlci if $pdlci;
                            $mtu  = $pmtu if ($pmtu > 32 && $pmtu < 1013);
                            my $dfield = $v->{d} ? $pdlci : 0;
                            my $rmtu   = $v->{mtu} ? $v->{mtu} : ($pmtu || 666);
                            my $rflow  = ($flow == 0xF0) ? 0xE0 : $flow;
                            my $rcred  = ($flow == 0xF0) ? 7 : 0;
                            $pn_payload = pack("C4 v C C", $dfield, $rflow, 0, $ack, $rmtu, 0, $rcred);
                            syswrite($sock, mcc_frame($v->{a}, $v->{m}, 0x20, $pn_payload));
                            $pn_wait    = 1;
                            $pn_sent_at = time();
                            plog(sprintf("PN cmd dlci=%d flow=0x%02x peer_mtu=%d -> rsp #%d [%s]",
                                 $pdlci, $flow, $pmtu, $vi, $vname));
                        } elsif ($mt == 0x38) {               # MSC -> 回显
                            syswrite($sock, mcc_frame($v->{a}, $v->{m}, 0x38, $md));
                            plog(sprintf("MSC cmd dlci=%d sig=0x%02x -> rsp",
                                 ord(substr($md, 0, 1)),
                                 length($md) > 1 ? ord(substr($md, 1, 1)) : 0));
                        } elsif ($mt == 0x24 || $mt == 0x04 || $mt == 0x08) {   # RPN / NSC / Test
                            syswrite($sock, mcc_frame($v->{a}, $v->{m}, $mt, $md));
                            plog(sprintf("MCC 0x%02x -> echo rsp", $mt));
                        } elsif ($mt == 0xA0 || $mt == 0x60) {  # FCon / FConOff
                            syswrite($sock, mcc_frame($v->{a}, $v->{m}, $mt, $md));
                            plog(sprintf("MCC 0x%02x -> ok rsp", $mt));
                        } else {
                            plog(sprintf("MCC type=0x%02x mo=0x%02x unhandled", $mt, $mo));
                        }
                    } elsif ($d && $d == $dlci && $len) {
                        plog("RX<-phone ${len}B " . unpack('H*', substr($body, 0, 16)));
                        syswrite(STDOUT, $body);
                    } else {
                        plog(sprintf("UIH dlci=%d len=%d ignored (dlci=$dlci)", $d, $len));
                    }
                }
            }
        }

        # ---- 回了 PN 但对方没发 SABM(DLCI)：换下一种形式重发 ----
        if ($pn_wait && time() - $pn_sent_at >= 2) {
            unless ($PINNED) {
                $vi = ($vi + 1) % scalar(@PN_VARIANTS);
                $v  = $PN_VARIANTS[$vi];
                $vname = $v->{name};
                save_variant($vi);
            }
            my ($dfield) = $pn_payload =~ /^(.)/;
            my $rmtu = $v->{mtu} ? $v->{mtu} : 666;
            my $flow = ord(substr($pn_payload, 1, 1));
            my $ack  = ord(substr($pn_payload, 3, 1));
            $pn_payload = pack("C4 v C C", $v->{d} ? $dlci : 0, $flow, 0, $ack, $rmtu, 0, 0);
            syswrite($sock, mcc_frame($v->{a}, $v->{m}, 0x20, $pn_payload));
            $pn_sent_at = time();
            plog("PN 无 SABM 回应 -> 重发变体 #$vi [$vname]");
        }
    }
    plog("session ended established=$established dlci=$dlci");
    close($sock);
}

my $srv = l2cap_listen($PSM_RFCOMM);
my $served = 0;
if ($srv) {
    plog("rfcomm server listening PSM 3, waiting $mac");
    print STDERR "RFCOMM 服务端就绪，等待手机连接\n";
    my $deadline = time() + 900;
    while (time() < $deadline) {
        my $sock;
        my $c = accept($sock, $srv);
        unless ($c) { select(undef, undef, undef, 0.2); next; }
        plog("incoming RFCOMM connection accepted");
        rfcomm_session($sock);
        $served = 1;
        plog("session closed, back to accept");
    }
    close($srv);
    plog("accept window expired");
} else {
    plog("listen PSM 3 failed");
}
$srv = undef unless $served;

# ===== 回退：主动连手机（老路径，仅当本地无法监听时）=====
if (!$srv) {
    my $chan = 1;
    socket(my $sd, $AF_BT, $SEQPACKET, $L2CAP) or do { print STDERR "socket fail $!\n"; exit 1; };
    my $sa = pack("S S a6 S C x", $AF_BT, 1, $ba, 0, 0);
    if (connect($sd, $sa)) {
        my $params = "\x35\x11\x1c" . $svc_uuid . "\xff\xff\x35\x03\x09\x00\x04" . "\x00";
        my $pkt = pack("C n n", 6, 1, length($params)) . $params;
        syswrite($sd, $pkt);
        my $resp = read_sock($sd, 12);
        if (defined $resp) {
            my $hex = unpack("H*", $resp);
            if ($hex =~ /19000308([0-9a-f]{2})/) {
                my $ch = hex($1);
                $chan = $ch if $ch >= 1 && $ch <= 30;
            }
        }
        close($sd);
    }
    plog("client fallback channel=$chan");
    my $dlci = ($chan << 1) | 1;
    socket(my $sock, $AF_BT, $SEQPACKET, $L2CAP) or do { print STDERR "socket fail\n"; exit 1; };
    my $peer = pack("S S a6 S C x", $AF_BT, $PSM_RFCOMM, $ba, 0, 0);
    unless (connect($sock, $peer)) { print STDERR "Linux蓝牙桥接失败：RFCOMM 连接失败 $!\n"; exit 1; }
    syswrite($sock, ctrl_frame(1, 0, 0x3F));
    my $r = read_sock($sock, 12);
    unless (defined $r && (ord(substr($r, 1, 1)) & 0xEF) == 0x63) { print STDERR "MUX 失败\n"; exit 1; }
    my $pn = pack("C4 v C C", $dlci, 0xF0, 0, 0, 1013, 0, 30);
    syswrite($sock, mcc_frame(1, 1, 0x20, $pn));
    read_sock($sock, 12);
    syswrite($sock, ctrl_frame(1, $dlci, 0x3F));
    my $u = read_sock($sock, 12);
    unless (defined $u && (ord(substr($u, 1, 1)) & 0xEF) == 0x63) { print STDERR "DLC 失败\n"; exit 1; }
    syswrite($sock, mcc_frame(1, 1, 0x38, pack("C2", ADDR(1, $dlci), 0x8D | 0x01)));
    plog("client mode connected dlci=$dlci");
}

# 到这里 $sock 一定是可用的（服务端或客户端），开始双向透传
close($srv) if $srv;

my $inbuf = '';
my $out_dlci = $dlci || 3;
my $mtu = $mtu || 1013;

while (1) {
    my $rin = '';
    vec($rin, fileno($sock), 1) = 1;
    vec($rin, fileno(STDIN), 1) = 1;
    my $n = select(my $rout = $rin, undef, undef, 60);
    if ($n > 0) {
        if (vec($rout, fileno($sock), 1)) {
            my $b = '';
            my $k = sysread($sock, $b, 8192);
            last unless defined $k && $k > 0;
            $inbuf .= $b;
            my $cont = 1;
            while (length($inbuf) >= 3) {
                my $a  = ord(substr($inbuf, 0, 1));
                my $c  = ord(substr($inbuf, 1, 1));
                my $l0 = ord(substr($inbuf, 2, 1));
                my ($len, $hlen);
                if ($l0 & 1) { $len = $l0 >> 1; $hlen = 3; }
                else {
                    last if length($inbuf) < 4;
                    my $l1 = ord(substr($inbuf, 3, 1));
                    $len = ($l1 << 7) | ($l0 >> 1);
                    $hlen = 4;
                }
                my $tail = 1;
                if (($c & 0xEF) == 0xEF && $len == 0 && ($c & 0x10)) { $tail = 2; }
                last if length($inbuf) < $hlen + $len + $tail;
                my $body = substr($inbuf, $hlen, $len);
                substr($inbuf, 0, $hlen + $len + $tail) = '';
                my $type = $c & 0xEF;
                if (($a & 1) == 0 || ($type != 0x2F && $type != 0x0F && $type != 0x63 && $type != 0x53 && $type != 0x43 && $type != 0xEF)) {
                    # 若当前字节不是合法 RFCOMM 帧头（如多余的单字节/credits），向右滑动 1 字节重同步
                    plog(sprintf("RESYNC drop byte 0x%02x (next=0x%02x)", $a, $c));
                    substr($inbuf, 0, 1) = '';
                    next;
                }
                my $d    = $a >> 2;
                plog(sprintf("RX type=0x%02x dlci=%d len=%d body=%s", $type, $d, $len, unpack('H*', substr($body, 0, 32))));

                if ($type == 0xEF) {
                    if ($d == 0) {
                        next unless length($body) >= 2;
                        my $mt = ord(substr($body, 1, 1)) & 0xFC;
                        if ($mt == 0xE0) { syswrite($sock, mcc_frame(0, 0, 0x38, substr($body, 3))); }
                        elsif ($mt == 0x80) { syswrite($sock, mcc_frame(0, 0, 0x20, substr($body, 3))); }
                    } elsif ($d == $out_dlci) {
                        syswrite(STDOUT, $body) if length($body);
                    }
                } elsif ($type == 0x2F) {
                    syswrite($sock, ctrl_frame(0, $d, 0x73));
                } elsif ($type == 0x43) {
                    syswrite($sock, ctrl_frame(0, $d, 0x73));
                    $cont = 0;
                    last;
                }
            }
            last unless $cont;
        }
        if (vec($rout, fileno(STDIN), 1)) {
            my $b = '';
            my $k = sysread(STDIN, $b, 8192);
            last unless defined $k && $k > 0;
            while (length($b) > 0) {
                my $chunk = substr($b, 0, $mtu);
                substr($b, 0, $mtu) = '';
                my $w = syswrite($sock, uih_data($out_dlci, $chunk));
                plog(sprintf("TX dlci=%d n=%d wrote=%s", $out_dlci, length($chunk), defined $w ? $w : 'undef'));
            }
        }
    }
}

close($sock);
exit 0;
