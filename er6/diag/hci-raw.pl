#!/usr/bin/perl
# hci-raw.pl — userspace raw HCI over /dev/ttyS2 (bypass kernel hci0 init)
# usage: perl hci-raw.pl <cmd> [args...]
#   probe            reset + read version/BD_ADDR
#   mac <XX:..>      write factory MAC (reversed vendor cmd)
#   name <str>       write local name
#   scan             piscan + wide scan windows + SSP
#   monitor [secs]   print events (link key req, conn, etc)
$| = 1;
my $DEV = '/dev/ttyS2';
$SIG{ALRM} = sub { die "UART setup timeout\n" };
alarm 4;
open(my $fh, '+<', $DEV) or die "open $DEV: $!";
binmode $fh;
# raw 115200 8N1 via stty (system call, perl stripped has no termios)
system('stty', '-F', $DEV, 'raw', '115200', '-echo', 'min', '0', 'time', '2') == 0
    or die "stty failed\n";
alarm 0;

sub xchg {
    my ($pkt, $wait) = @_;
    my $op = unpack('v', substr($pkt,1,2));
    local $SIG{ALRM} = sub { die sprintf("HCI 0x%04X timeout\n", $op) };
    alarm($wait || 3);
    syswrite($fh, $pkt) == length($pkt) or die "UART short write: $!\n";
    my $resp = '';
    while (1) {
        my $buf = '';
        my $n = sysread($fh, $buf, 512);
        die "UART read: $!\n" unless defined $n;
        next unless $n;
        $resp .= $buf;
        while (length($resp) >= 3) {
            my ($type,$event,$len) = unpack('C3',$resp);
            die "Unexpected H4 packet type $type\n" unless $type == 4;
            last if length($resp) < 3 + $len;
            my $frame = substr($resp,0,3+$len,'');
            next unless ($event == 14 || $event == 15) && $len >= 4;
            next unless unpack('v',substr($frame,$event == 14 ? 4 : 5,2)) == $op;
            my $status = ord(substr($frame,$event == 14 ? 6 : 3,1));
            next if $event == 15 && !$status;
            alarm 0;
            printf "HCI 0x%04X status=0x%02X\n",$op,$status;
            die "Controller rejected command: ".hexs($frame)."\n" if $status;
            return $frame;
        }
    }
}
sub cmd {
    my ($ogf, $ocf, @params) = @_;
    my $op = ($ogf << 10) | $ocf;
    my $p = pack('C*', @params);
    return xchg(pack('CvC', 0x01, $op, length($p)) . $p);
}
sub hexs { return uc unpack('H*', $_[0]); }

my $c = shift @ARGV || 'probe';
if ($c eq 'probe') {
    my $r = cmd(0x03, 0x0003);
    printf "reset -> %s\n", hexs($r);
    $r = cmd(0x04, 0x0001);
    printf "version -> %s\n", hexs($r);
    $r = cmd(0x04, 0x0009);
    printf "bdaddr -> %s\n", hexs($r);
    $r = cmd(0x08, 0x0003);
    die "Short LE features response\n" if length($r) < 15;
    my $dle = (ord(substr($r,7,1)) & 0x20) ? 1 : 0;
    printf "LE features -> %s DLE=%d\n", hexs($r), $dle;
    if ($dle) {
        $r = cmd(0x08, 0x002f);
        die "Short LE maximum data length response\n" if length($r) < 15;
        printf "LE max data length -> %s\n",hexs($r);
    }
} elsif ($c eq 'mac') {
    my @b = reverse map { hex } split(/:/, $ARGV[0]);
    my $r = cmd(0x3f, 0x0001, @b);
    printf "write mac -> %s\n", hexs($r);
    $r = cmd(0x04, 0x0009);
    printf "bdaddr now -> %s\n", hexs($r);
} elsif ($c eq 'name') {
    my $n = $ARGV[0]; $n .= "\0" x (248 - length($n));
    my $r = cmd(0x03, 0x0013, unpack('C*', $n));
    printf "name -> %s\n", hexs($r);
} elsif ($c eq 'scan') {
    cmd(0x03, 0x001e, 0x00,0x04,0x00,0x04);
    cmd(0x03, 0x001c, 0x00,0x04,0x00,0x04);
    cmd(0x03, 0x0056, 0x01);
    my $r = cmd(0x03, 0x001a, 0x03);
    printf "piscan -> %s\n", hexs($r);
    $r = cmd(0x03, 0x0024, 0x0c,0x04,0x20);
    printf "class -> %s\n", hexs($r);
} elsif ($c eq 'monitor') {
    my $secs = $ARGV[0] || 20;
    my $t0 = time();
    while (time() - $t0 < $secs) {
        my $buf = '';
        my $n = sysread($fh, $buf, 512);
        if (defined $n && $n > 0) { printf "EV %s\n", hexs($buf); }
        else { select(undef,undef,undef,0.1); }
    }
}
close $fh;
print "RAW_DONE\n";
