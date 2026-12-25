// aec_helper.c - ER6 CarPlay 电话回声消除助手 (静态链接 libspeexdsp + libopus)
//
// 用途: 通话时把 iPhone 下行(对方说话, 车机喇叭播放)作为参考信号 (far-end),
// 对车机麦克风采集 (near-end + 回声) 做 Speex 声学回声消除, 得到残留 PCM (本地人声)。
// 后续 HPF/降采样/AGC/Opus 编码仍由宿主完成。
//
// 用法: aec_helper [filter_ms=300] [far_delay_frames=6] [play_gain_pct=100]
//   filter_ms        : Speex 自适应滤波器长度(ms), 覆盖剩余延迟+混响 (60..1000)
//   far_delay_frames : far-end 参考相对当前 mic 帧的延迟帧数(20ms/帧), 覆盖
//                      aplay 缓冲 + 声学 + 采集路径延迟; 0 表示不延迟(直接用最新 far)
//   play_gain_pct    : 下行播放 PCM 的软件增益(百分比, 100=不放大, 如 150=1.5x), 带软限幅;
//                      参考信号(far)与送喇叭的 PCM 使用同一缩放后的信号, 保证 AEC 匹配
//   stdin : 帧流 [type:1B][len:4B BE][payload]
//             type=1 : 下行 opus 包 (48k 单声道), 解码为 far-end 参考 + 播放 PCM
//             type=2 : 麦克风 48k 单声道 s16le PCM (20ms = 1920 字节 = 960 样本)
//   stdout: 帧流 [type:1B][len:4B BE][payload]
//             type=1 : 解码后的播放 PCM (48k 单声道 s16le, 已乘 play_gain), 宿主送 aplay 播放
//             type=2 : 回声消除 + 残余抑制后的残留 PCM (48k 单声道 s16le, 20ms 一帧)
//
// 参考延迟: far 队列保留最近 far_delay_frames 帧; 每收到一帧 mic 弹出最旧一帧
// 作为 far-end reference (队列不足时以静音作参考)。
//
// 编译: 见 build_aec_helper.sh (交叉编译 arm-none-linux-gnueabihf)
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <unistd.h>
#include <stdint.h>
#include "opus.h"
#include "speex/speex_echo.h"
#include "speex/speex_preprocess.h"

#define AEC_RATE       48000
#define AEC_FRAME_MS   20
#define AEC_FRAME_LEN  (AEC_RATE * AEC_FRAME_MS / 1000)   // 960 samples
#define FARQ_MAX       40                                  // far 队列容量上限 (最长 780ms)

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
static int write_frame(int fd, unsigned int type, const unsigned char *payload, uint32_t len) {
  unsigned char h[5];
  h[0] = (unsigned char)type;
  h[1] = (len >> 24) & 0xff; h[2] = (len >> 16) & 0xff; h[3] = (len >> 8) & 0xff; h[4] = len & 0xff;
  if (write_full(fd, h, 5) < 0) return -1;
  if (len > 0 && write_full(fd, payload, len) < 0) return -1;
  return 0;
}

int main(int argc, char **argv) {
  int filter_ms = argc > 1 ? atoi(argv[1]) : 300;
  int far_delay = argc > 2 ? atoi(argv[2]) : 0;
  int play_gain = argc > 3 ? atoi(argv[3]) : 150;
  if (filter_ms < 60) filter_ms = 60;
  if (filter_ms > 1000) filter_ms = 1000;
  if (far_delay < 0) far_delay = 0;
  if (far_delay > FARQ_MAX - 1) far_delay = FARQ_MAX - 1;
  if (play_gain < 50) play_gain = 50;
  if (play_gain > 400) play_gain = 400;

  int err = 0;
  OpusDecoder *dec = opus_decoder_create(AEC_RATE, 1, &err);
  if (!dec || err != OPUS_OK) { fprintf(stderr, "aec: opus_decoder_create failed %d\n", err); return 1; }

  SpeexEchoState *echo = speex_echo_state_init(AEC_FRAME_LEN, AEC_RATE * filter_ms / 1000);
  if (!echo) { fprintf(stderr, "aec: speex_echo_state_init failed\n"); return 1; }
  int sr = AEC_RATE;
  speex_echo_ctl(echo, SPEEX_ECHO_SET_SAMPLING_RATE, &sr);

  // 残余回声抑制: Speex 预处理器的回声抑制 (非线性), 配合 AEC 能把残余回声再压一截。
  // 用 echo_state 让 preprocess 拿到 residual echo 估计; 不启用其内置 AGC (宿主已有 AGC)。
  SpeexPreprocessState *den = speex_preprocess_state_init(AEC_FRAME_LEN, AEC_RATE);
  if (!den) { fprintf(stderr, "aec: speex_preprocess_state_init failed\n"); return 1; }
  speex_preprocess_ctl(den, SPEEX_PREPROCESS_SET_ECHO_STATE, echo);
  int denoise = 1, noise_suppress = -15;
  int echo_suppress = -55, echo_suppress_active = -25;
  speex_preprocess_ctl(den, SPEEX_PREPROCESS_SET_DENOISE, &denoise);
  speex_preprocess_ctl(den, SPEEX_PREPROCESS_SET_NOISE_SUPPRESS, &noise_suppress);
  speex_preprocess_ctl(den, SPEEX_PREPROCESS_SET_ECHO_SUPPRESS, &echo_suppress);
  speex_preprocess_ctl(den, SPEEX_PREPROCESS_SET_ECHO_SUPPRESS_ACTIVE, &echo_suppress_active);
  int agc = 0;
  speex_preprocess_ctl(den, SPEEX_PREPROCESS_SET_AGC, &agc);

  static spx_int16_t far_q[FARQ_MAX][AEC_FRAME_LEN];
  int far_n = 0;
  spx_int16_t *mic = (spx_int16_t *)calloc(AEC_FRAME_LEN, sizeof(spx_int16_t));
  spx_int16_t *out = (spx_int16_t *)calloc(AEC_FRAME_LEN, sizeof(spx_int16_t));
  spx_int16_t far_zero[AEC_FRAME_LEN];
  unsigned char *pkt = (unsigned char *)malloc(65536);
  short *decbuf = (short *)malloc(sizeof(short) * 5760 * 2);
  if (!mic || !out || !pkt || !decbuf) { fprintf(stderr, "aec: oom\n"); return 1; }
  memset(far_zero, 0, sizeof(far_zero));

  long long mic_frames = 0, far_frames = 0;
  for (;;) {
    unsigned char hdr[5];
    int r = read_full(0, hdr, 5);
    if (r <= 0) break;
    unsigned int type = hdr[0];
    uint32_t len = ((uint32_t)hdr[1] << 24) | ((uint32_t)hdr[2] << 16) | ((uint32_t)hdr[3] << 8) | hdr[4];
    if (len > 65535) { fprintf(stderr, "aec: bad len %u\n", len); break; }
    if (len > 0 && read_full(0, pkt, len) != 1) break;

    if (type == 1 || type == 3) {
      // 下行 opus 包 -> 解码 -> 若为通话(type=1)应用播放增益(软限幅), 导航(type=3)原样
      // -> 输出播放 PCM + 作为 far-end 入队 (输入是什么就参考什么, 与喇叭一致)
      int n = opus_decode(dec, pkt, (opus_int32)len, decbuf, 5760, 0);
      if (n > 0) {
        if (type == 1 && play_gain != 100) {
          for (int i = 0; i < n; i++) {
            int v = (int)((long long)decbuf[i] * play_gain / 100);
            if (v > 30000) v = 30000; else if (v < -30000) v = -30000;
            decbuf[i] = (short)v;
          }
        }
        if (write_frame(1, 1, (const unsigned char *)decbuf, (uint32_t)(n * sizeof(short))) < 0) break;
        // 参考队列只保留最近 far_delay 帧(超过丢最旧), 使 pop 出的 far 总是约 far_delay 帧之前
        if (far_n >= far_delay) {
          if (far_n > 0) {
            memmove(far_q[0], far_q[1], (size_t)(far_n - 1) * sizeof(far_q[0]));
            far_n--;
          }
        }
        memset(far_q[far_n], 0, AEC_FRAME_LEN * sizeof(spx_int16_t));
        memcpy(far_q[far_n], decbuf, (size_t)(n < AEC_FRAME_LEN ? n : AEC_FRAME_LEN) * sizeof(short));
        far_n++;
        far_frames++;
      } else {
        fprintf(stderr, "aec: decode err %d\n", n);
      }
    } else if (type == 2) {
      // mic 帧: 取最旧的 far 作参考(无则静音) -> Speex AEC -> 输出残留 PCM
      const spx_int16_t *ref;
      memset(mic, 0, AEC_FRAME_LEN * sizeof(spx_int16_t));
      size_t n = len < AEC_FRAME_LEN * 2 ? len : AEC_FRAME_LEN * 2;
      memcpy(mic, pkt, n);
      if (far_n > 0) {
        ref = far_q[0];
        memmove(far_q[0], far_q[1], (size_t)(far_n - 1) * sizeof(far_q[0]));
        far_n--;
      } else {
        ref = far_zero;
      }
      speex_echo_cancellation(echo, mic, ref, out);
      speex_preprocess_run(den, out);
      if (write_frame(1, 2, (const unsigned char *)out, AEC_FRAME_LEN * sizeof(spx_int16_t)) < 0) break;
      mic_frames++;
      if (mic_frames % 250 == 0) {
        fprintf(stderr, "aec: mic=%lld far=%lld q=%d filter=%dms\n",
                mic_frames, far_frames, far_n, filter_ms);
      }
    } else {
      fprintf(stderr, "aec: unknown type %u\n", type);
    }
  }
  fprintf(stderr, "aec: exit mic=%lld far=%lld\n", mic_frames, far_frames);
  speex_preprocess_state_destroy(den);
  speex_echo_state_destroy(echo);
  opus_decoder_destroy(dec);
  free(mic); free(out); free(pkt); free(decbuf);
  return 0;
}
