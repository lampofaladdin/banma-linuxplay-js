#!/usr/bin/perl
use strict; no warnings;
# Replicates the bridge frame-parser length logic to verify credit handling.
# Returns list of parsed frames: [type, dlci, len, credit, body_hex, consumed]
sub parse_frames {
    my ($inbuf) = @_;
    my @out;
    while (length($inbuf) >= 3) {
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
        my $has_credit = ($type == 0xEF && ($c & 0x10)) ? 1 : 0;
        my $extra = $has_credit ? 1 : 0;
        last if length($inbuf) < $hlen + $extra + $len + 1;
        my $credit = $has_credit ? ord(substr($inbuf, $hlen, 1)) : 0;
        my $body = substr($inbuf, $hlen + $extra, $len);
        my $consumed = $hlen + $extra + $len + 1;
        push @out, [$type, $d, $len, $credit, unpack('H*',$body), $consumed];
        substr($inbuf, 0, $consumed) = '';
    }
    return (\@out, $inbuf);
}

my $fail = 0;
# Case 1: credit UIH  1b ff 01 0f 93  (dlci6, len0, credit15, fcs93)
my ($f1, $rem1) = parse_frames(pack('H*','1bff010f93'));
if (@$f1 == 1 && $f1->[0][0]==0xEF && $f1->[0][1]==6 && $f1->[0][2]==0 && $f1->[0][3]==15 && $f1->[0][5]==5 && $rem1 eq '') {
    print "OK credit-UIH: dlci6 len0 credit15 consumed5 remainder-empty\n";
} else { print "FAIL credit-UIF: ", scalar(@$f1), " frames\n"; $fail++; }

# Case 2: credit UIH followed by another frame — must not misalign
#   frame A: 1b ff 07 0f 414243 93   (dlci6 len3 credit15 body ABC fcs93; EA len=(3<<1)|1=07)
#   frame B: 03 3f 01 1c            (SABM dlci0)
my ($f2, $rem2) = parse_frames(pack('H*','1bff070f41424393'.'033f011c'));
if (@$f2 == 2
    && $f2->[0][3]==15 && $f2->[0][4] eq '414243' && $f2->[0][2]==3
    && $f2->[1][0]==0x2F && $f2->[1][1]==0 && $rem2 eq '') {
    print "OK credit-UIH + SABM: body=ABC then SABM dlci0, no misalignment\n";
} else {
    print "FAIL two-frame: got ", scalar(@$f2), " frames; rem=", unpack('H*',$rem2), "\n";
    for my $f (@$f2) { print "   [", join(',',@$f), "]\n"; }
    $fail++;
}

# Case 3: plain UIH without P/F (no credit) — 03 ef 02 4142 fcs
my ($f3, $rem3) = parse_frames(pack('H*','03ef05414299'));  # len2 body AB, fcs placeholder
if (@$f3==1 && $f3->[0][3]==0 && $f3->[0][2]==2) {
    print "OK plain-UIH: no credit byte, len2\n";
} else { print "FAIL plain-UIH\n"; $fail++; }

print $fail ? "PARSE_REGRESSION_FAIL\n" : "PARSE_REGRESSION_OK\n";
exit($fail?1:0);
