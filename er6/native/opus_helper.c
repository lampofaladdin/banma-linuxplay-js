// opus_helper.c - ER6 CarPlay 电话音频助手 (静态链接 libopus)
// 用法:
//   opus_helper decode
//       stdin:  [4字节大端长度][opus包] 循环
//       stdout: 48k 单声道 s16le PCM 连续流
//   opus_helper encode <sampleRate> <bitrate> <frameMs>
//       stdin:  sampleRate 单声道 s16le PCM 连续流
//       stdout: [4字节大端长度][opus包] 循环 (每 frameMs 一帧)
//   opus_helper selftest
//       内部编码/解码回环验证, 打印统计, 返回 0
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <unistd.h>
#include <stdint.h>
#include <math.h>
#include "opus.h"

static int read_full(int fd, unsigned char *buf, size_t n) {
  size_t got = 0;
  while (got < n) {
    ssize_t r = read(fd, buf + got, n - got);
    if (r == 0) return (got == 0) ? 0 : -1;
    if (r < 0) { if (errno == EINTR) continue; return -1; }
    got += (size_t)r;
  }
  return 1;
}
static int write_full(int fd, const unsigned char *buf, size_t n) {
  size_t done = 0;
  while (done < n) {
    ssize_t w = write(fd, buf + done, n - done);
    if (w < 0) { if (errno == EINTR) continue; return -1; }
    done += (size_t)w;
  }
  return 0;
}
static int write_u32be(int fd, uint32_t v) {
  unsigned char h[4];
  h[0] = (v >> 24) & 0xff; h[1] = (v >> 16) & 0xff; h[2] = (v >> 8) & 0xff; h[3] = v & 0xff;
  return write_full(fd, h, 4);
}
static int read_u32be(int fd, uint32_t *out) {
  unsigned char h[4];
  int r = read_full(fd, h, 4);
  if (r <= 0) return r;
  *out = ((uint32_t)h[0] << 24) | ((uint32_t)h[1] << 16) | ((uint32_t)h[2] << 8) | h[3];
  return 1;
}

static int do_decode(void) {
  int err = 0;
  OpusDecoder *dec = opus_decoder_create(48000, 1, &err);
  if (!dec || err != OPUS_OK) { fprintf(stderr, "opus_decoder_create failed %d\n", err); return 1; }
  unsigned char *pkt = NULL; size_t pktcap = 0;
  short *pcm = (short *)malloc(sizeof(short) * 5760 * 2);
  if (!pcm) return 1;
  uint32_t len = 0; int r;
  while ((r = read_u32be(0, &len)) == 1) {
    if (len == 0 || len > 65535) { fprintf(stderr, "bad packet len %u\n", len); break; }
    if (len > pktcap) { pkt = (unsigned char *)realloc(pkt, len); pktcap = len; }
    if (!pkt) return 1;
    if (read_full(0, pkt, len) != 1) break;
    int frames = opus_decode(dec, pkt, (opus_int32)len, pcm, 5760, 0);
    if (frames < 0) {
      fprintf(stderr, "opus_decode err %d (len=%u)\n", frames, len);
      // 丢帧: 不输出, 继续
      continue;
    }
    if (write_full(1, (unsigned char *)pcm, (size_t)frames * sizeof(short)) < 0) break;
  }
  free(pcm); free(pkt); opus_decoder_destroy(dec);
  return 0;
}

static int do_encode(int rate, int bitrate, int frameMs) {
  if (rate != 48000 && rate != 24000 && rate != 16000) { fprintf(stderr, "bad rate %d\n", rate); return 1; }
  if (frameMs != 20 && frameMs != 10 && frameMs != 40 && frameMs != 60) { fprintf(stderr, "bad frameMs %d\n", frameMs); return 1; }
  int frameSamples = rate * frameMs / 1000;
  int err = 0;
  OpusEncoder *enc = opus_encoder_create(rate, 1, OPUS_APPLICATION_VOIP, &err);
  if (!enc || err != OPUS_OK) { fprintf(stderr, "opus_encoder_create failed %d\n", err); return 1; }
  opus_encoder_ctl(enc, OPUS_SET_BITRATE(bitrate));
  opus_encoder_ctl(enc, OPUS_SET_VBR(1));
  opus_encoder_ctl(enc, OPUS_SET_COMPLEXITY(8));
  opus_encoder_ctl(enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
  opus_encoder_ctl(enc, OPUS_SET_INBAND_FEC(0));
  opus_encoder_ctl(enc, OPUS_SET_PACKET_LOSS_PERC(0));
  short *pcm = (short *)malloc(sizeof(short) * frameSamples);
  unsigned char pkt[4000];
  if (!pcm) return 1;
  for (;;) {
    int rr = read_full(0, (unsigned char *)pcm, (size_t)frameSamples * sizeof(short));
    if (rr != 1) break;   // EOF 或半帧: 结束(不补零帧)
    int n = opus_encode(enc, pcm, frameSamples, pkt, (opus_int32)sizeof(pkt));
    if (n < 0) { fprintf(stderr, "opus_encode err %d\n", n); continue; }
    if (write_u32be(1, (uint32_t)n) < 0) break;
    if (write_full(1, pkt, (size_t)n) < 0) break;
  }
  free(pcm); opus_encoder_destroy(enc);
  return 0;
}

static int do_selftest(void) {
  int rate = 48000, frameMs = 20, frameSamples = 960, bitrate = 96000;
  int err = 0;
  OpusEncoder *enc = opus_encoder_create(rate, 1, OPUS_APPLICATION_VOIP, &err);
  if (!enc || err != OPUS_OK) { fprintf(stderr, "enc create failed\n"); return 1; }
  opus_encoder_ctl(enc, OPUS_SET_BITRATE(bitrate));
  OpusDecoder *dec = opus_decoder_create(48000, 1, &err);
  if (!dec || err != OPUS_OK) { fprintf(stderr, "dec create failed\n"); return 1; }
  short in[960], out[960];
  unsigned char pkt[4000];
  long long sum_e = 0, sum_s = 0; int total = 0, pkts = 0, maxpkt = 0;
  for (int f = 0; f < 50; f++) {
    for (int i = 0; i < frameSamples; i++) {
      int t = f * frameSamples + i;
      in[i] = (short)(12000.0 * sin(2.0 * M_PI * 440.0 * t / rate));
    }
    int n = opus_encode(enc, in, frameSamples, pkt, sizeof(pkt));
    if (n < 0) { fprintf(stderr, "encode err %d\n", n); return 1; }
    pkts++; if (n > maxpkt) maxpkt = n;
    int frames = opus_decode(dec, pkt, n, out, 960, 0);
    if (frames != 960) { fprintf(stderr, "decode frames=%d\n", frames); return 1; }
    // 跳过前 5 帧编码器预热
    if (f >= 5) {
      for (int i = 0; i < 960; i++) {
        double s = in[i], e = out[i] - in[i];
        sum_s += (long long)(s * s); sum_e += (long long)(e * e);
      }
      total++;
    }
  }
  double snr = 10.0 * log10((sum_s + 1.0) / (sum_e + 1.0));
  printf("selftest ok: opus %s, pkts=%d maxpkt=%d snr=%.1fdB\n", opus_get_version_string(), pkts, maxpkt, snr);
  opus_encoder_destroy(enc); opus_decoder_destroy(dec);
  return (snr > 5.0) ? 0 : 2;
}

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s decode|encode <rate> <bitrate> <frameMs>|selftest\n", argv[0]); return 1; }
  if (!strcmp(argv[1], "decode")) return do_decode();
  if (!strcmp(argv[1], "selftest")) return do_selftest();
  if (!strcmp(argv[1], "encode")) {
    if (argc < 5) { fprintf(stderr, "encode needs rate bitrate frameMs\n"); return 1; }
    return do_encode(atoi(argv[2]), atoi(argv[3]), atoi(argv[4]));
  }
  fprintf(stderr, "unknown mode\n");
  return 1;
}
