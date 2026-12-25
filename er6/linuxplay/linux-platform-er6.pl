#!/usr/bin/perl
# linux-platform-er6.pl —— ER6 版蓝牙桥（基于 MG6 v2 适配）
# ER6: 内核 hci0 经 patchram(--no2bytes) 修复后可 UP RUNNING,
#   走内核 L2CAP socket (AF_BLUETOOTH)。内核无 RFCOMM 模块,
#   RFCOMM/TS07.10 复用仍由本 perl 桥在用户态实现。
#   list                 枚举已配对设备（给引擎 nativeList）
#   bluetooth <MAC>      引擎调用：做 RFCOMM 服务端等手机连入，失败回退主动连手机
#   sdpd                 常驻 SDP 服务器（PSM 1）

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
sub fcs {
    my ($b) = @_;
    my $f = 0xff;
    for my $x (unpack('C*', $b)) { $f = $T[$f ^ $x]; }
    return (~$f) & 0xff;
}
sub fcs2 { my ($a, $c) = @_; return fcs(pack('C2', $a, $c)); }
sub fcs3 { my ($a, $c, $l) = @_; return fcs(pack('C3', $a, $c, $l)); }
sub ADDR { my ($cr, $dlci) = @_; return ((($dlci & 0x3f) << 2) | ($cr << 1) | 1) & 0xff; }
sub LEN8 { my ($n) = @_; return (($n << 1) | 1) & 0xff; }
sub ctrl_frame {
    my ($cr, $dlci, $cmd) = @_;
    my $a = ADDR($cr, $dlci);
    my $l = LEN8(0);
    return pack('C4', $a, $cmd, $l, fcs3($a, $cmd, $l));   # FCS 覆盖 地址+控制+长度
}
sub mcc_frame {
    my ($cr_a, $cr_m, $type, $data) = @_;
    my $a = ADDR($cr_a, 0);
    my $c = 0xEF;
    my $mo = (($type << 2) | ($cr_m << 1) | 1) & 0xff;      # EA=1, 6位类型左移2
    my $pay = pack('C2', $mo, LEN8(length($data))) . $data;
    return pack('C3', $a, $c, LEN8(length($pay))) . $pay . pack('C', fcs2($a, $c));
}
sub uih_data {
    my ($dlci, $data, $cr) = @_;
    $cr = 1 unless defined $cr;
    my $a = ADDR($cr, $dlci);
    my $c = 0xEF;
    my $n = length($data);
    my $hdr;
    if ($n > 127) { $hdr = pack('C4', $a, $c, (($n << 1) & 0xfe), ((($n >> 7) << 1) | 1)); }
    else { $hdr = pack('C3', $a, $c, LEN8($n)); }
    return $hdr . $data . pack('C', fcs2($a, $c));
}

sub read_sock {
    my ($s, $timeout) = @_;
    my $rin = ''; vec($rin, fileno($s), 1) = 1;
    return undef unless select(my $rout = $rin, undef, undef, $timeout);
    my $b = ''; my $n = sysread($s, $b, 4096);
    return undef unless defined $n && $n > 0;
    return $b;
}

sub local_addr {
    my $addr = '';
    if (open(my $fh, '<', '/sys/class/bluetooth/hci0/address')) {
        $addr = <$fh>; chomp $addr; $addr =~ s/\s+//g; close($fh);
    }
    if ($addr eq '' || $addr eq '00:00:00:00:00:00') {
        if (open(my $fh, '<', '/keyinfo/bt/bluesdk/saic_addr.txt')) {
            $addr = <$fh>; close($fh);
            $addr =~ s/[^0-9A-Fa-f:]//g;   # 文件带 NUL 结尾, chomp 去不掉
        }
    }
    return uc($addr || '');
}

# ---------- mode: list ----------
if ($mode eq 'list') {
    my $addr = local_addr();
    my @devs;
    my %seen;
    my $names = "/var/lib/bluetooth/$addr/names";
    if ($addr ne '' && open(my $fh, '<', $names)) {
        while (my $line = <$fh>) {
            chomp $line;
            next unless $line =~ /^([0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5})\s+(.*)$/;
            my $m = uc($1);
            my $s = $3;
            $s =~ s/([\\"])/\\$1/g;
            push @devs, '{"address":"' . $m . '","name":"' . $s . '"}';
            $seen{$m} = 1;
        }
        close($fh);
    }
    my @ddb;
    if (opendir(my $dh, '/keyinfo/bt/bluesdk')) {
        @ddb = map { "/keyinfo/bt/bluesdk/$_" } sort grep { /^Device\..*\.ddb$/ } readdir($dh);
        closedir $dh;
    }
    for my $f (@ddb) {
        my $m = $f;
        next unless $m =~ /Device\.([0-9A-F]{2}(?:\.[0-9A-F]{2}){5})\.ddb$/i;
        $m = uc($1); $m =~ s/\./:/g;
        next if $seen{$m};
        my $s = $m;
        if (open(my $fh, '<', $f)) {
            binmode($fh);
            my $txt = do { local $/; <$fh> }; close($fh);
            if ($txt =~ /rl\.dev_[0-9a-f]{12}\x00([^\x00]{1,64})\x00/) {
                $s = $1;
                $s =~ s/([\\"])/\\$1/g;
            }
        }
        push @devs, '{"address":"' . $m . '","name":"' . $s . '"}';
    }
    print '{"adapter":"' . $addr . '","devices":[' . join(',', @devs) . "]}\n";
    exit 0;
}

# ---------- SDP 记录 ----------
my $svc_uuid = pack("H*", "00000000decafadedecadeafdecacaff");

sub sdp_attrs {
    # 属性值部分(不含 09+attrId 头), 与 MG6 原版逐字节一致
    my $a0 = "\x0a\x00\x01\x00\x00";                                   # ServiceRecordHandle u32
    my $a1 = "\x35\x11\x1c" . $svc_uuid;                               # ServiceClassIDList SEQ{UUID128}
    my $a4 = "\x35\x0c\x35\x03\x19\x01\x00\x35\x05\x19\x00\x03\x08" . chr($CHANNEL); # ProtocolDescriptorList
    my $a5 = "\x35\x03\x19\x10\x02";                                   # BrowseGroupList
    my $a9 = "\x35\x16\x35\x14\x1c" . $svc_uuid . "\x09\x01\x03";      # SupportedFeatures (含版本0x0103)
    my $nm = "LinuxPlay";
    my $a100 = "\x25" . chr(length($nm)) . $nm;                        # ServiceName
    my @attrs = (
        [0x0000, $a0], [0x0001, $a1], [0x0004, $a4],
        [0x0005, $a5], [0x0009, $a9], [0x0100, $a100],
    );
    my $out = '';
    for my $a (@attrs) { $out .= pack("C n", 0x09, $a->[0]) . $a->[1]; }
    return $out;
}
sub seq8 {
    my ($b) = @_;
    my $n = length($b);
    # DES 头: 0x35=8bit长度, 0x36=16bit, 0x37=32bit (SDP 规范)
    if ($n < 256)    { return "\x35" . chr($n) . $b; }
    elsif ($n < 65536) { return "\x36" . pack('n', $n) . $b; }
    else             { return "\x37" . pack('N', $n) . $b; }
}
sub sdp_blob { return sdp_attrs(); }   # 裸属性列表, 外层 SEQ 由响应函数包裹

sub sdp_handle {
    my ($c) = @_;
    my $n = 0;
    my $inbuf = '';
    while (1) {
        # 累积读取完整 SDP PDU (L2CAP seqpacket 可能分片)
        my ($id, $tid, $plen);
        while (1) {
            if (length($inbuf) >= 5) {
                ($id, $tid, $plen) = unpack("C n n", substr($inbuf, 0, 5));
                last if length($inbuf) >= 5 + $plen;
            }
            my $b = read_sock($c, 10);
            last unless defined $b && length($b);
            $inbuf .= $b;
        }
        last unless defined $id && length($inbuf) >= 5 + $plen;
        my $params = substr($inbuf, 5, $plen);
        substr($inbuf, 0, 5 + $plen) = '';
        plog(sprintf("SDP req id=0x%02x tid=0x%04x plen=%d params=%s", $id, $tid, $plen, unpack('H*', $params)));
        my $rsp = '';
        my $blob = sdp_blob();
        if ($id == 0x02) {
            my $hit = ($params =~ /\xde\xca\xfa\xde\xde\xca\xde\xaf\xde\xca\xca\xff/)
                   || ($params =~ /\x19\x01\x00/)
                   || ($params =~ /\x19\x00\x03/)
                   || ($params =~ /\x19\x10\x02/);
            $rsp = sdp_rsp_ss($tid, $hit);
        } elsif ($id == 0x04) {
            $rsp = sdp_rsp_attr($tid);
        } elsif ($id == 0x06) {
            $rsp = sdp_rsp_search_attr($tid);
        } else {
            $rsp = pack('C n n', 0x01, $tid, 2) . "\x00\x03";
        }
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

# ---------- SDP PDU 构造(与 sdp_handle 共用, 供离线回归) ----------
sub sdp_rsp_ss {
    my ($tid, $hit) = @_;
    my $p = $hit ? pack('nnNC', 1, 1, 0x00010000, 0) : pack('nnC', 0, 0, 0);
    return pack('C n n', 0x03, $tid, length($p)) . $p;
}
sub sdp_rsp_attr {
    my ($tid) = @_;
    my $des = seq8(sdp_blob());
    my $p = pack('n', length($des)) . $des . pack('C', 0);
    return pack('C n n', 0x05, $tid, length($p)) . $p;
}
sub sdp_rsp_search_attr {
    my ($tid) = @_;
    my $des = seq8(seq8(sdp_blob()));
    my $p = pack('n', length($des)) . $des . pack('C', 0);
    return pack('C n n', 0x07, $tid, length($p)) . $p;
}

# ---------- mode: sdptest ----------
if ($mode eq 'sdptest') {
    # 真实 0x02 ServiceSearchRequest (uuid-16 0x0100 L2CAP, max 48, cont 00)
    my $req = pack('C n n', 0x02, 0x0001, 8) . "\x35\x03\x19\x01\x00" . "\x00\x30\x00";
    my $rsp = sdp_rsp_ss(0x0001, 1);
    my $expect = "0300010009000100010001000000";
    print "ss_hit=" . unpack('H*', $rsp) . "\n";
    die "SS hit mismatch" unless unpack('H*', $rsp) eq $expect;
    my $miss = sdp_rsp_ss(0x0001, 0);
    die "SS miss mismatch" unless unpack('H*', $miss) eq "03000100050000000000";
    print "ss_miss=" . unpack('H*', $miss) . "\n";
    print "attr=" . unpack('H*', sdp_rsp_attr(0x0001)) . "\n";
    print "search_attr=" . unpack('H*', sdp_rsp_search_attr(0x0001)) . "\n";
    print "SDP_REGRESSION_OK\n";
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
my $PNVAR = '/data/linuxplay/pnvar.txt';

my @PN_VARIANTS = (
    { name=>'A1M1D1', a=>1, m=>1, d=>1, mtu=>0 },
    { name=>'A0M0D1', a=>0, m=>0, d=>1, mtu=>0 },
    { name=>'A1M0D1', a=>1, m=>0, d=>1, mtu=>0 },
    { name=>'A0M1D1', a=>0, m=>1, d=>1, mtu=>0 },
    { name=>'A1M1D0', a=>1, m=>1, d=>0, mtu=>0 },
    { name=>'A0M0D0', a=>0, m=>0, d=>0, mtu=>0 },
    { name=>'A1M1D1M666', a=>1, m=>1, d=>1, mtu=>666 },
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
    my $pn_wait     = 0;
    my $pending_tx  = '';      # 引擎数据缓存: DLC 未建立(SABM 未到)前不发
    my $tx_credits  = 0;       # 对端授予我方的发送 credit (credit-based 流控)
    my $flow_on     = 0;       # 是否协商了 credit-based 流控
    my ($vi, $v)    = load_variant();
    my $vname       = $v->{name};
    plog("PNVARIANT#$vi $vname");

    # 发送: DLC 建立后无条件分块发 pending_tx (与 MG6 原版一致, 不做 TX credit 门控)。
    # iPhone PN 给的初始 k=0, 若按 credit 门控会挡住 iAP2 sync 包导致协商超时。
    # RX 侧仍解析 credit 字节用于帧对齐, 但 TX 不受限。
    my $IAP_MARKER = pack('H*', 'ff550200ee10');
    my $flush_tx = sub {
        return unless $established && $dlci && length($pending_tx);
        my $chunk = 120;
        while (length($pending_tx) > 0) {
            my $is_marker = (substr($pending_tx, 0, 6) eq $IAP_MARKER);
            my $n = $is_marker ? 6 : $chunk;
            my $part = substr($pending_tx, 0, $n);
            substr($pending_tx, 0, $n) = '';
            syswrite($sock, uih_data($dlci, $part, 0));
            if ($is_marker) { plog("TX marker dlci=$dlci"); }
            else { plog("TX->phone ${n}B dlci=$dlci " . unpack('H*', substr($part,0,12))); }
        }
    };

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
            } else {
                $pending_tx .= $d;
                plog("STDIN recv ${k}B pending=" . length($pending_tx));
                $flush_tx->();
            }
        }

        # ---- 手机 -> 引擎 ----
        if (vec($rout, fileno($sock), 1)) {
            my $nb = '';
            my $kn = sysread($sock, $nb, 4096);
            if (!defined $kn) { plog("sysread error: $!"); $alive = 0; last; }
            if ($kn == 0) { plog("socket EOF (peer closed L2CAP)"); $alive = 0; last; }
            $inbuf .= $nb;

            while ($alive && length($inbuf) >= 3) {
                my $a  = ord(substr($inbuf, 0, 1));
                my $c  = ord(substr($inbuf, 1, 1));
                my $l0 = ord(substr($inbuf, 2, 1));
                my ($len, $hlen);
                if ($l0 & 1) { $len = $l0 >> 1; $hlen = 3; }
                else {
                    last if length($inbuf) < 4;
                    my $l1 = ord(substr($inbuf, 3, 1));
                    $len  = ($l1 << 7) | ($l0 >> 1);
                    $hlen = 4;
                }
                my $type = $c & 0xEF;
                my $d    = $a >> 2;
                # UIH 且 P/F(0x10) 置位 => 长度字段后多一个 credit 字节(不计入 len)
                my $credit = 0;
                my $has_credit = ($type == 0xEF && ($c & 0x10)) ? 1 : 0;
                my $extra = $has_credit ? 1 : 0;
                last if length($inbuf) < $hlen + $extra + $len + 1;
                if ($has_credit) { $credit = ord(substr($inbuf, $hlen, 1)); $tx_credits += $credit; }
                my $body = substr($inbuf, $hlen + $extra, $len);
                my $raw  = substr($inbuf, 0, $hlen + $extra + $len + 1);
                substr($inbuf, 0, $hlen + $extra + $len + 1) = '';
                plog(sprintf("RX type=0x%02x dlci=%d len=%d credit=%d %s", $type, $d, $len, $credit, unpack('H*', substr($raw, 0, 24))));

                if ($type == 0x2F) {                          # SABM -> UA（保留入站地址字节, FCS 覆盖3字节）
                    syswrite($sock, pack("C4", $a, 0x73, 0x01, fcs3($a, 0x73, 0x01)));
                    plog("SABM dlci=$d -> UA");
                    if ($d && $d == $dlci) {
                        $established = 1; $pn_wait = 0;
                        plog("*** PNVARIANT#$vi WORKS ($vname) dlci=$d ***");
                        save_variant($vi);
                        # MSC 首参数 = 编码后的 DLC 地址字节(=入站 SABM 的 $a), 不是裸 DLCI
                        syswrite($sock, mcc_frame(0, 1, 0x38, pack("C2", $a, 0x8D)));
                        plog(sprintf("TX MSC cmd dlci=%d addr=0x%02x sig=0x8d (port ready)", $d, $a));
                        $flush_tx->();
                    }
                } elsif ($type == 0x0F) {                     # DM (去P/F后=0F): 不复 UA, 不标建立
                    plog(sprintf("DM dlci=%d (ctrl=0x%02x) ignored", $d, $c));
                    if ($d && $d == $dlci) {
                        plog("DM on active dlci=$d — peer rejected, closing");
                        $alive = 0; last;
                    }
                } elsif ($type == 0x63) {                     # UA: 对端对我方命令的应答, 仅记录
                    plog(sprintf("UA dlci=%d (ctrl=0x%02x)", $d, $c));
                } elsif ($type == 0x43) {                     # DISC -> UA 并退出
                    syswrite($sock, pack("C4", $a, 0x73, 0x01, fcs3($a, 0x73, 0x01)));
                    plog("DISC dlci=$d -> UA, closing (variant #$vi rejected)");
                    if ($pn_wait) { save_variant($vi + 1); plog("next variant -> #" . (($vi + 1) % scalar(@PN_VARIANTS))); }
                    $alive = 0; last;
                } elsif ($type == 0xEF) {                     # UIH
                    if ($d == 0 && $len >= 2) {               # MCC
                        my $mo = ord(substr($body, 0, 1));
                        my $mt = ($mo >> 2) & 0x3F;
                        my $is_cmd = ($mo & 0x02) ? 1 : 0;    # C/R: 1=命令, 0=响应
                        my $mn = ord(substr($body, 1, 1)) >> 1;
                        my $md = substr($body, 2, $mn);

                        if ($mt == 0x20) {                    # PN (DLC 参数协商)
                            my $pdlci = ord(substr($md, 0, 1));
                            my $flow  = ord(substr($md, 1, 1)) & 0xF0;
                            my $ack   = length($md) >= 4 ? ord(substr($md, 3, 1)) : 0;
                            my $pmtu  = length($md) >= 6 ? unpack("v", substr($md, 4, 2)) : 666;
                            my $pk    = length($md) >= 8 ? ord(substr($md, 7, 1)) : 0;
                            $dlci = $pdlci if $pdlci;
                            $mtu  = $pmtu if ($pmtu > 32 && $pmtu < 1013);
                            $tx_credits = $pk;
                            $flow_on    = ($flow != 0) ? 1 : 0;
                            if ($is_cmd) {
                                # 入站 PN 命令: 回应一次 PN 响应(C/R=0), 接受对端流控方法
                                my $dfield = $v->{d} ? $pdlci : 0;
                                my $rmtu   = $v->{mtu} ? $v->{mtu} : ($pmtu || 666);
                                $pn_payload = pack("C4 v C C", $dfield, $flow, 0, $ack, $rmtu, 0, 15);
                                syswrite($sock, mcc_frame($v->{a}, 0, 0x20, $pn_payload));
                                $pn_wait = 0;   # 已回应命令, 不再定时重发
                                plog(sprintf("PN CMD dlci=%d flow=0x%02x mtu=%d k=%d -> RSP flow=0x%02x k=15 tx_cr=%d",
                                     $pdlci, $flow, $pmtu, $pk, $flow, $tx_credits));
                            } else {
                                # 入站 PN 响应: 只更新状态, 停止重发, 不再回 PN
                                $pn_wait = 0;
                                plog(sprintf("PN RSP dlci=%d flow=0x%02x mtu=%d k=%d tx_cr=%d (no reply)",
                                     $pdlci, $flow, $pmtu, $pk, $tx_credits));
                            }
                        } elsif ($mt == 0x38) {               # MSC
                            if ($is_cmd) {
                                syswrite($sock, mcc_frame($v->{a}, 0, 0x38, $md));
                                plog(sprintf("MSC CMD dlci=%d sig=0x%02x -> RSP",
                                     ord(substr($md, 0, 1)),
                                     length($md) > 1 ? ord(substr($md, 1, 1)) : 0));
                            } else {
                                plog("MSC RSP (no reply)");
                            }
                        } elsif ($mt == 0x24 || $mt == 0x04 || $mt == 0x08) {   # RPN / NSC / Test
                            if ($is_cmd) { syswrite($sock, mcc_frame($v->{a}, 0, $mt, $md)); plog(sprintf("MCC 0x%02x CMD -> RSP", $mt)); }
                            else { plog(sprintf("MCC 0x%02x RSP (no reply)", $mt)); }
                        } elsif ($mt == 0xA0 || $mt == 0x60) {  # FCon / FConOff
                            if ($is_cmd) { syswrite($sock, mcc_frame($v->{a}, 0, $mt, $md)); plog(sprintf("MCC 0x%02x CMD -> RSP", $mt)); }
                            else { plog(sprintf("MCC 0x%02x RSP (no reply)", $mt)); }
                        } else {
                            plog(sprintf("MCC type=0x%02x mo=0x%02x cmd=%d unhandled", $mt, $mo, $is_cmd));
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
            $pn_payload = pack("C4 v C C", $v->{d} ? $dlci : 0, $flow, 0, $ack, $rmtu, 0, 15);
            syswrite($sock, mcc_frame($v->{a}, $v->{m}, 0x20, $pn_payload));
            $pn_sent_at = time();
            plog("PN no SABM -> variant #$vi [$vname]");
        }

        # 收到新 credit 后, 把缓存的引擎数据发出去
        $flush_tx->();
    }
    plog("session ended established=$established dlci=$dlci");
    close($sock);
}

# ---------- RFCOMM 客户端模式: 车机主动连 iPhone 的 iAP2 通道 (daily 自动重连) ----------
# 只在 daily 模式启用(ER6_DAILY=1); 非 daily 保持原来的“等 iPhone 入站”流程不变。
# 依据 2026-12-16 实车抓包:
#   - iPhone 的 iAP2 服务 UUID 是 00000000-deca-fade-deca-deafdecacafe (SDP 查到 RFCOMM channel 1)
#   - 车机作为发起方: SABM mux -> PN(cmd,dlci=2) -> SABM dlci2 -> MSC(cmd, md=ADDR(1,2)+0x8d)
#     DLCI = channel*2 (channel 1 -> 2), 地址字节 ADDR(1,2)=0x0b, UIH 数据 C/R=1
#   - iPhone 作为应答方会发 MSC CMD(md=0x0b,0x8d), 必须回 MSC RSP(echo md, cr_m=0), 否则其不认为 DLC ready
#   - SDP 查询须在 AUTH ENCRYPT 链路上进行: 先 hcitool cc/auth/enc, 再经 PSM1 查询
my $want_client = (($ENV{ER6_DAILY} || '') eq '1');

# 检测 busybox timeout 语法: busybox 用 "-t N cmd"; GNU 用 "N cmd"
my $TO_OPT = '';
{
    if (system("/usr/bin/timeout -t 1 true >/dev/null 2>&1") == 0) { $TO_OPT = '-t '; }
}

sub sh_out {
    my ($cmd) = @_;
    my $out = '';
    if (open(my $fh, '-|', '/bin/sh', '-c', $cmd)) {
        local $/; $out = <$fh> || ''; close($fh);
    }
    return $out;
}

sub hci_encrypted {
    my ($mac) = @_;
    my $out = sh_out('/usr/bin/hcitool con 2>/dev/null');
    return ($out =~ /\Q$mac\E.*AUTH.*ENCRYPT/i) ? 1 : 0;
}

sub hci_link_up {
    my ($mac) = @_;
    return 1 if hci_encrypted($mac);
    my $to = "/usr/bin/timeout ${TO_OPT}5";
    system("$to /usr/bin/hcitool cc $mac >/dev/null 2>&1");
    system("$to /usr/bin/hcitool auth $mac >/dev/null 2>&1");
    system("$to /usr/bin/hcitool enc $mac 1 >/dev/null 2>&1");
    select(undef, undef, undef, 0.5);
    return hci_encrypted($mac) ? 1 : 0;
}

sub client_connect_iapp2 {
    my $chan = 1;
    my $iap_uuid = pack("H*", "00000000decafadedecadeafdecacafe");
    # 1) SDP 查询 iPhone iAP2 服务 (PSM 1); 保持这条 PSM1 连接到 PSM3 建立之后再关,
    #    同时它也让 ACL 在握手期间不空闲断开。
    my $sd = undef;
    if (socket($sd, $AF_BT, $SEQPACKET, $L2CAP)) {
        my $sa = pack("S S a6 S C x", $AF_BT, 1, $ba, 0, 0);
        if (connect($sd, $sa)) {
            my $params = "\x35\x11\x1c" . $iap_uuid . "\xff\xff\x35\x03\x09\x00\x04" . "\x00";
            syswrite($sd, pack("C n n", 6, 1, length($params)) . $params);
            my $resp = read_sock($sd, 3);
            if (defined $resp) {
                my $hex = unpack("H*", $resp);
                if ($hex =~ /19000308([0-9a-f]{2})/) {
                    my $ch = hex($1);
                    $chan = $ch if $ch >= 1 && $ch <= 30;
                }
            }
        } else {
            close($sd); $sd = undef;
        }
    }
    return undef unless defined $sd;
    my $dlci = ($chan << 1) & 0x3f;
    # 2) 连 iPhone RFCOMM (PSM 3)
    my $sock;
    unless (socket($sock, $AF_BT, $SEQPACKET, $L2CAP)) { close($sd); return undef; }
    my $peer = pack("S S a6 S C x", $AF_BT, $PSM_RFCOMM, $ba, 0, 0);
    unless (connect($sock, $peer)) { close($sock); close($sd); return undef; }
    # 保留 $sd 打开会占着 PSM1 连接; 关掉它, ACL 仍有 PSM3 连接保活
    close($sd);
    return { sock => $sock, chan => $chan, dlci => $dlci };
}

sub rfcomm_client_session {
    # $srv: 入站监听 socket; 若 select 到可读说明 iPhone(手动点 LinuxPlay) 正在连入,
    # 立即中止客户端会话, 让主循环 accept 并转入手动入站流程(避免自动失败连带破坏手动兜底)。
    my ($sock, $chan, $dlci, $check_stop, $srv) = @_;
    my $inbuf = '';
    my $pending_tx = '';
    my $stdin_open = 1;
    my $alive = 1;
    my $mux_ok = 0;
    my $dlc_ok = 0;
    my $last_rx = time();
    my $tx_any = 0;
    my $rx_data = 0;      # 是否收到过手机 iAP2 数据帧(收到过则不再因静默中止会话)
    my $tx_credits = 0;   # 客户端方向 iPhone 是应答方: PN RSP k=0, 之后用 UIH P/F 帧补 credit
    my $IAP_MARKER = pack('H*', 'ff550200ee10');
    plog("client start chan=$chan dlci=$dlci");

    my $handle_mcc = sub {
        my ($body) = @_;
        return unless length($body) >= 2;
        my $mo = ord(substr($body, 0, 1));
        my $mt = ($mo >> 2) & 0x3F;
        my $is_cmd = ($mo & 0x02) ? 1 : 0;    # MCC C/R: 1=命令, 0=响应
        my $mn = ord(substr($body, 1, 1)) >> 1;
        return if length($body) < 2 + $mn;
        my $md = substr($body, 2, $mn);
        if ($mt == 0x20) {                    # PN
            if ($is_cmd) {
                my $pdlci = ord(substr($md, 0, 1));
                my $flow  = ord(substr($md, 1, 1)) & 0xF0;
                my $ack   = length($md) >= 4 ? ord(substr($md, 3, 1)) : 0;
                my $pmtu  = length($md) >= 6 ? unpack("v", substr($md, 4, 2)) : 666;
                my $pn_rsp = pack("C4 v C C", $pdlci, $flow, 0, $ack, $pmtu, 0, 15);
                syswrite($sock, mcc_frame(1, 0, 0x20, $pn_rsp));
                plog(sprintf("client PN CMD dlci=%d -> RSP k=15", $pdlci));
            } else {
                my $pk = length($md) >= 8 ? ord(substr($md, 7, 1)) : 0;
                $tx_credits += $pk;
                plog("client PN RSP k=$pk tx_credits=$tx_credits");
            }
        } elsif ($mt == 0x38) {               # MSC
            if ($is_cmd) {
                syswrite($sock, mcc_frame(1, 0, 0x38, $md));
                plog(sprintf("client MSC CMD md=%s -> RSP", unpack('H*', $md)));
            } else {
                plog("client MSC RSP");
            }
        } elsif ($mt == 0x24 || $mt == 0x04 || $mt == 0x08 || $mt == 0xA0 || $mt == 0x60) {
            if ($is_cmd) { syswrite($sock, mcc_frame(1, 0, $mt, $md)); }
            plog(sprintf("client MCC 0x%02x %s", $mt, $is_cmd ? "CMD->RSP" : "RSP"));
        } else {
            plog(sprintf("client MCC type=0x%02x unhandled", $mt));
        }
    };

    my $parse_sock = sub {
        while ($alive && length($inbuf) >= 3) {
            my $a  = ord(substr($inbuf, 0, 1));
            my $c  = ord(substr($inbuf, 1, 1));
            my $l0 = ord(substr($inbuf, 2, 1));
            my ($len, $hlen);
            if ($l0 & 1) { $len = $l0 >> 1; $hlen = 3; }
            else {
                last if length($inbuf) < 4;
                my $l1 = ord(substr($inbuf, 3, 1));
                $len = ($l1 << 7) | ($l0 >> 1); $hlen = 4;
            }
            my $type = $c & 0xEF;
            my $d    = $a >> 2;
            my $has_credit = ($type == 0xEF && ($c & 0x10)) ? 1 : 0;
            my $extra = $has_credit ? 1 : 0;
            last if length($inbuf) < $hlen + $extra + $len + 1;
            my $credit = $has_credit ? ord(substr($inbuf, $hlen, 1)) : 0;
            my $body = substr($inbuf, $hlen + $extra, $len);
            my $raw  = substr($inbuf, 0, $hlen + $extra + $len + 1);
            substr($inbuf, 0, $hlen + $extra + $len + 1) = '';
            plog(sprintf("client RX type=0x%02x dlci=%d len=%d credit=%d %s", $type, $d, $len, $credit, unpack('H*', substr($raw, 0, 24))));
            if ($type == 0x2F) {              # SABM -> UA(回显地址)
                syswrite($sock, pack("C4", $a, 0x73, 0x01, fcs3($a, 0x73, 0x01)));
                plog("client SABM dlci=$d -> UA");
            } elsif ($type == 0x0F) {          # DM
                plog(sprintf("client DM dlci=%d ctrl=0x%02x", $d, $c));
                if ($d == $dlci) { plog("client DM on active dlci=$d, closing"); $alive = 0; last; }
            } elsif ($type == 0x63) {          # UA
                plog("client UA dlci=$d");
                if ($d == 0) { $mux_ok = 1; }
                elsif ($d == $dlci) { $dlc_ok = 1; }
            } elsif ($type == 0x43) {          # DISC
                syswrite($sock, pack("C4", $a, 0x73, 0x01, fcs3($a, 0x73, 0x01)));
                plog("client DISC dlci=$d -> UA, closing");
                $alive = 0; last;
            } elsif ($type == 0xEF) {          # UIH
                if ($d == 0) {
                    $handle_mcc->($body);
                } elsif ($d == $dlci && $len > 0) {
                    plog("client RX<-phone ${len}B " . unpack('H*', substr($body, 0, 16)));
                    $rx_data = 1;
                    syswrite(STDOUT, $body);
                    # 手机是应答方: 它发数据消耗的是我方 PN 给的 credit(k=15)。
                    # 每收到一条数据帧就补 1 credit(UIH P/F=1, len=0)，否则手机额度耗尽后
                    # 只能发 credit 帧而无法再发 ACK/响应，iAP2 会话卡死。
                    my $ca = ADDR(1, $dlci);
                    syswrite($sock, pack('C5', $ca, 0xff, 0x01, 1, fcs2($ca, 0xff)));
                } elsif ($d == $dlci && $len == 0 && $has_credit) {
                    $tx_credits += $credit;
                    plog("client credit +$credit tx_credits=$tx_credits");
                } elsif ($d != $dlci) {
                    plog(sprintf("client UIH dlci=%d len=%d ignored", $d, $len));
                }
            } else {
                plog(sprintf("client unknown type=0x%02x dlci=%d", $type, $d));
            }
        }
    };
    my $pump_sock = sub {
        my ($timeout) = @_;
        my $rin = ''; vec($rin, fileno($sock), 1) = 1;
        return 0 unless select(my $rout = $rin, undef, undef, $timeout);
        my $b = ''; my $k = sysread($sock, $b, 4096);
        if (!defined $k) { plog("client sysread error: $!"); $alive = 0; return 0; }
        if ($k == 0) { plog("client socket EOF"); $alive = 0; return 0; }
        $last_rx = time();
        $inbuf .= $b;
        $parse_sock->();
        return 1;
    };
    my $stop_now = sub { return ($check_stop && $check_stop->()) ? 1 : 0; };
    my $incoming_waiting = sub {
        return 0 unless defined $srv;
        my $rin = ''; vec($rin, fileno($srv), 1) = 1;
        return select(my $rout = $rin, undef, undef, 0) ? 1 : 0;
    };
    my $engine_gone = 0;

    # 1) MUX SABM
    syswrite($sock, ctrl_frame(1, 0, 0x3F));
    my $t0 = time();
    while ($alive && !$mux_ok && time() - $t0 < 4) {
        last if $stop_now->();
        $pump_sock->(0.5);
    }
    unless ($mux_ok) { plog("client MUX no UA"); return 0; }
    # 2) PN 命令 (k=15)
    syswrite($sock, mcc_frame(1, 1, 0x20, pack("C4 v C C", $dlci, 0xF0, 0, 0, 666, 0, 15)));
    $t0 = time();
    while ($alive && time() - $t0 < 1) { $pump_sock->(0.2); }
    # 3) DLC SABM
    syswrite($sock, ctrl_frame(1, $dlci, 0x3F));
    $t0 = time();
    while ($alive && !$dlc_ok && time() - $t0 < 4) {
        last if $stop_now->();
        $pump_sock->(0.5);
    }
    unless ($dlc_ok) { plog("client DLC no UA"); return 0; }
    # 4) MSC 命令: md 首字节 = 本 DLC 的地址字节 ADDR(1,$dlci)=0x0b
    syswrite($sock, mcc_frame(1, 1, 0x38, pack("C2", ADDR(1, $dlci), 0x8D)));
    plog(sprintf("client MSC cmd sent md=%02x8d", ADDR(1, $dlci)));

    # 5) 引擎 <-> 手机 透传
    # 客户端方向 iPhone 是 RFCOMM 应答方: credit 门控 + 保持 iAP2 报文边界。
    # 实测乱切跨报文且无视 credit 时 iPhone 只 ACK 到某条后就不再回包(引擎 iAP2确认超时)。
    my $flush_tx = sub {
        return unless $dlc_ok && length($pending_tx);
        while (length($pending_tx) > 0) {
            if (substr($pending_tx, 0, 6) eq $IAP_MARKER && length($pending_tx) >= 6) {
                last if $tx_credits < 1;
                syswrite($sock, uih_data($dlci, substr($pending_tx, 0, 6), 1));
                substr($pending_tx, 0, 6) = '';
                $tx_credits--;
                $tx_any = 1;
                plog("client TX marker dlci=$dlci credit=$tx_credits");
                next;
            }
            if (substr($pending_tx, 0, 2) eq "\xff\x5a") {
                last if length($pending_tx) < 4;
                my $plen = unpack("n", substr($pending_tx, 2, 2));
                if ($plen >= 9 && $plen <= 4096) {
                    last if length($pending_tx) < $plen;      # 等整条 iAP2 报文到齐
                    my $need = int(($plen + 119) / 120);
                    last if $tx_credits < $need;              # credit 不够就等，不拆半包
                    for (my $off = 0; $off < $plen; ) {
                        my $n = $plen - $off; $n = 120 if $n > 120;
                        my $part = substr($pending_tx, $off, $n);
                        syswrite($sock, uih_data($dlci, $part, 1));   # 发起方 C/R=1
                        $tx_credits--;
                        $tx_any = 1;
                        plog("client TX->phone ${n}B dlci=$dlci credit=$tx_credits " . unpack('H*', substr($part, 0, 12)));
                        $off += $n;
                    }
                    substr($pending_tx, 0, $plen) = '';
                    next;
                }
                # 非法长度: 落到下面按原始数据发
            }
            last if $tx_credits < 1;
            my $n = length($pending_tx); $n = 120 if $n > 120;
            my $part = substr($pending_tx, 0, $n);
            substr($pending_tx, 0, $n) = '';
            syswrite($sock, uih_data($dlci, $part, 1));
            $tx_credits--;
            $tx_any = 1;
            plog("client TX raw ${n}B dlci=$dlci credit=$tx_credits " . unpack('H*', substr($part, 0, 12)));
        }
    };
    while ($alive) {
        last if $stop_now->();
        if ($incoming_waiting->()) { plog("client abort: incoming RFCOMM waiting"); last; }
        # iAP2 无应答保护: 已发过数据但 iPhone 从未回过任何 iAP2 数据帧(8s) -> 结束客户端会话,
        # 回到监听, 保证手机手动点 LinuxPlay 的入站流程可用。
        # 注意: 一旦收到过 iAP2 数据(协商/认证已建立), 网络交接期间蓝牙通道可能安静十几秒,
        # 不可因此掐掉会话(会撞上 pair-setup 导致 iPhone 关闭整个 CarPlay 会话), 交给 socket 错误/EOF 收尾。
        if ($tx_any && !$rx_data && time() - $last_rx > 8) { plog("client abort: no iAP2 response for 8s"); last; }
        my $rin = '';
        vec($rin, fileno($sock), 1) = 1;
        vec($rin, fileno(STDIN), 1) = 1 if $stdin_open;
        my $rout = $rin;
        my $rs = select($rout, undef, undef, 0.3);
        if (!defined $rs) { next; }
        if ($stdin_open && vec($rout, fileno(STDIN), 1)) {
            my $d = '';
            my $k = sysread(STDIN, $d, 2048);
            if (!defined $k || $k <= 0) {
                $stdin_open = 0;
                $engine_gone = 1;
                plog("client stdin closed (engine gone)");
                last;   # 引擎走了: 结束客户端会话并退出
            } else {
                $pending_tx .= $d;
                plog("client STDIN recv ${k}B pending=" . length($pending_tx));
            }
        }
        if (vec($rout, fileno($sock), 1)) { $pump_sock->(0); }
        $flush_tx->();
    }
    plog("client session ended");
    return $engine_gone ? 2 : 1;
}

my $srv = l2cap_listen($PSM_RFCOMM);
if ($srv) {
    plog("rfcomm server listening PSM 3, waiting $mac");
    print STDERR "RFCOMM 服务端就绪，等待手机连接\n";
    my $deadline = time() + 900;
    my $last_attempt = 0;
    my $stdin_closed = 0;
    while (time() < $deadline) {
        my $rin = '';
        vec($rin, fileno($srv), 1) = 1;
        my $rout = $rin;
        my $rs = select($rout, undef, undef, 0.3);
        if (defined $rs && $rs > 0 && vec($rout, fileno($srv), 1)) {
            my $c = accept(my $cli, $srv);
            if (defined $c) {
                plog("incoming RFCOMM connection accepted");
                rfcomm_session($cli);
                close($cli);
                plog("session closed, back to accept");
                next;
            }
        }
        if ($want_client && !$stdin_closed && time() - $last_attempt >= 1) {
            $last_attempt = time();
            my $c = undef;
            if (hci_encrypted($mac) || hci_link_up($mac)) {
                $c = client_connect_iapp2();
            }
            if ($c) {
                plog("client mode connected chan=$c->{chan} dlci=$c->{dlci}");
                my $r = rfcomm_client_session($c->{sock}, $c->{chan}, $c->{dlci}, undef, $srv);
                close($c->{sock});
                if ($r == 2) { $stdin_closed = 1; last; }
            }
        }
    }
    close($srv);
    plog("accept window expired");
    exit 0;
}

# 监听 PSM3 失败: daily 模式尝试客户端模式, 否则退出(与旧版行为一致)
plog("listen PSM 3 failed");
if ($want_client) {
    my $deadline = time() + 600;
    while (time() < $deadline) {
        if (hci_encrypted($mac) || hci_link_up($mac)) {
            my $c = client_connect_iapp2();
            if ($c) {
                plog("client mode connected chan=$c->{chan} dlci=$c->{dlci}");
                my $r = rfcomm_client_session($c->{sock}, $c->{chan}, $c->{dlci}, undef);
                close($c->{sock});
                exit 0 if $r == 2;
            }
        }
        select(undef, undef, undef, 2);
    }
    exit 1;
}
# 非 daily: 旧的客户端回退(保留兼容)
{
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
    my $d = ($chan << 1) & 0x3f;
    socket(my $sock, $AF_BT, $SEQPACKET, $L2CAP) or do { print STDERR "socket fail\n"; exit 1; };
    my $peer = pack("S S a6 S C x", $AF_BT, $PSM_RFCOMM, $ba, 0, 0);
    unless (connect($sock, $peer)) { print STDERR "Linux蓝牙桥接失败：RFCOMM 连接失败 $!\n"; exit 1; }
    syswrite($sock, ctrl_frame(1, 0, 0x3F));
    my $r = read_sock($sock, 12);
    unless (defined $r && (ord(substr($r, 1, 1)) & 0xEF) == 0x63) { print STDERR "MUX 失败\n"; exit 1; }
    my $pn = pack("C4 v C C", $d, 0xF0, 0, 0, 1013, 0, 30);
    syswrite($sock, mcc_frame(1, 1, 0x20, $pn));
    read_sock($sock, 12);
    syswrite($sock, ctrl_frame(1, $d, 0x3F));
    my $u = read_sock($sock, 12);
    unless (defined $u && (ord(substr($u, 1, 1)) & 0xEF) == 0x63) { print STDERR "DLC 失败\n"; exit 1; }
    syswrite($sock, mcc_frame(1, 1, 0x38, pack("C2", ADDR(1, $d), 0x8D)));
    plog("client mode connected dlci=$d");
    my $inbuf = '';
    my $mtu2 = 1013;
    while (1) {
        my $rin = '';
        vec($rin, fileno($sock), 1) = 1;
        vec($rin, fileno(STDIN), 1) = 1;
        my $n = select(my $rout = $rin, undef, undef, 60);
        last unless $n > 0;
        if (vec($rout, fileno($sock), 1)) {
            my $b = '';
            my $k = sysread($sock, $b, 8192);
            last unless defined $k && $k > 0;
            $inbuf .= $b;
            while (length($inbuf) >= 3) {
                my $a  = ord(substr($inbuf, 0, 1));
                my $c  = ord(substr($inbuf, 1, 1));
                my $l0 = ord(substr($inbuf, 2, 1));
                my ($len, $hlen);
                if ($l0 & 1) { $len = $l0 >> 1; $hlen = 3; }
                else {
                    last if length($inbuf) < 4;
                    my $l1 = ord(substr($inbuf, 3, 1));
                    $len = ($l1 << 7) | ($l0 >> 1); $hlen = 4;
                }
                my $tail = 1;
                if (($c & 0xEF) == 0xEF && $len == 0 && ($c & 0x10)) { $tail = 2; }
                last if length($inbuf) < $hlen + $len + $tail;
                my $body = substr($inbuf, $hlen, $len);
                substr($inbuf, 0, $hlen + $len + $tail) = '';
                my $type = $c & 0xEF;
                my $dd    = $a >> 2;
                if ($type == 0xEF) {
                    if ($dd == 0) {
                        next unless length($body) >= 2;
                        my $mo = ord(substr($body, 0, 1));
                        my $mt = ($mo >> 2) & 0x3F;
                        my $is_cmd = ($mo & 0x02) ? 1 : 0;
                        my $mn = ord(substr($body, 1, 1)) >> 1;
                        my $md = substr($body, 2, $mn);
                        if ($mt == 0x38 && $is_cmd) { syswrite($sock, mcc_frame(1, 0, 0x38, $md)); }
                        elsif ($mt == 0x20 && $is_cmd) { syswrite($sock, mcc_frame(1, 0, 0x20, $md)); }
                    } elsif ($dd == $d) {
                        syswrite(STDOUT, $body) if length($body);
                    }
                } elsif ($type == 0x2F) {
                    syswrite($sock, pack("C4", $a, 0x73, 0x01, fcs3($a, 0x73, 0x01)));
                } elsif ($type == 0x43) {
                    syswrite($sock, pack("C4", $a, 0x73, 0x01, fcs3($a, 0x73, 0x01)));
                    exit 0;
                }
            }
        }
        if (vec($rout, fileno(STDIN), 1)) {
            my $b = '';
            my $k = sysread(STDIN, $b, 8192);
            last unless defined $k && $k > 0;
            while (length($b) > 0) {
                my $chunk = substr($b, 0, $mtu2);
                substr($b, 0, $mtu2) = '';
                syswrite($sock, uih_data($d, $chunk, 1));
            }
        }
    }
}
