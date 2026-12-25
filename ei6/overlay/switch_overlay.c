// Native Wayland overlay for the CarPlay/factory switch button (legacy libwayland-client ABI).
// 960x1280 ARGB8888 transparent full-screen surface, input region = button hotspot only,
// so touches outside the button pass through to CarPlay video / factory HMI below.
#define _GNU_SOURCE
#include <stdarg.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/mman.h>

#define W 960
#define H 1280
#define STRIDE (W*4)
#define BUF_SZ ((size_t)STRIDE*H)
#define HOT_X 880
#define HOT_Y 552
#define HOT_W 80
#define HOT_H 176
#define SHM_FORMAT_ARGB8888 0

struct wl_display; struct wl_proxy; struct wl_interface;
struct wl_registry; struct wl_compositor; struct wl_surface; struct wl_region;
struct wl_shm; struct wl_shm_pool; struct wl_buffer; struct wl_shell; struct wl_shell_surface;

extern struct wl_display *wl_display_connect(const char *name);
extern void wl_display_disconnect(struct wl_display *display);
extern int wl_display_dispatch(struct wl_display *display);
extern int wl_display_roundtrip(struct wl_display *display);
extern int wl_display_flush(struct wl_display *display);
extern int wl_display_get_error(struct wl_display *display);
extern struct wl_proxy *wl_proxy_marshal_constructor(struct wl_proxy *proxy, uint32_t opcode, const struct wl_interface *interface, ...);
extern void wl_proxy_marshal(struct wl_proxy *proxy, uint32_t opcode, ...);
extern int wl_proxy_add_listener(struct wl_proxy *proxy, void (**implementation)(void), void *data);
extern void wl_proxy_destroy(struct wl_proxy *proxy);
extern const struct wl_interface wl_registry_interface;
extern const struct wl_interface wl_compositor_interface;
extern const struct wl_interface wl_surface_interface;
extern const struct wl_interface wl_region_interface;
extern const struct wl_interface wl_shm_interface;
extern const struct wl_interface wl_shm_pool_interface;
extern const struct wl_interface wl_buffer_interface;
extern const struct wl_interface wl_shell_interface;
extern const struct wl_interface wl_shell_surface_interface;

static struct wl_display *D;
static struct wl_compositor *COMP;
static struct wl_shm *SHM;
static struct wl_shell *SHELL;
static struct wl_surface *SURF;
static struct wl_shell_surface *SS;
static struct wl_buffer *BUF;
static struct wl_shm_pool *POOL;


static void logmsg(const char *fmt, ...){
    char buf[256];
    va_list ap; va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    if(n > 0){ if(n > (int)sizeof(buf)) n = (int)sizeof(buf); ssize_t r = write(2, buf, (size_t)n); (void)r; }
}

static int write_full(int fd, const void *buf, size_t len){
    const char *p=buf;
    while(len>0){ ssize_t n=write(fd,p,len); if(n<0){ if(errno==EINTR) continue; return -1;} if(n==0) return -1; p+=n; len-=n; }
    return 0;
}

static struct wl_registry *display_get_registry(struct wl_display *d){
    return (struct wl_registry *)wl_proxy_marshal_constructor((struct wl_proxy *)d, 1, &wl_registry_interface, NULL);
}
static struct wl_proxy *registry_bind(struct wl_registry *r, uint32_t name, const struct wl_interface *iface, uint32_t ver, const char *iname){
    return wl_proxy_marshal_constructor((struct wl_proxy *)r, 0, iface, name, iname, ver, NULL);
}
static struct wl_region *compositor_create_region(struct wl_compositor *c){
    return (struct wl_region *)wl_proxy_marshal_constructor((struct wl_proxy *)c, 1, &wl_region_interface, NULL);
}
static struct wl_surface *compositor_create_surface(struct wl_compositor *c){
    return (struct wl_surface *)wl_proxy_marshal_constructor((struct wl_proxy *)c, 0, &wl_surface_interface, NULL);
}
static void region_add(struct wl_region *r, int32_t x, int32_t y, int32_t w, int32_t h){
    wl_proxy_marshal((struct wl_proxy *)r, 1, x, y, w, h);
}
static void region_destroy(struct wl_region *r){ wl_proxy_marshal((struct wl_proxy *)r, 0); wl_proxy_destroy((struct wl_proxy *)r); }
static struct wl_shm_pool *shm_create_pool(struct wl_shm *s, int fd, int32_t size){
    return (struct wl_shm_pool *)wl_proxy_marshal_constructor((struct wl_proxy *)s, 0, &wl_shm_pool_interface, NULL, fd, size);
}
static struct wl_buffer *pool_create_buffer(struct wl_shm_pool *p, int32_t off, int32_t w, int32_t h, int32_t stride, uint32_t fmt){
    return (struct wl_buffer *)wl_proxy_marshal_constructor((struct wl_proxy *)p, 0, &wl_buffer_interface, NULL, off, w, h, stride, fmt);
}
static struct wl_shell_surface *shell_get_shell_surface(struct wl_shell *sh, struct wl_surface *surf){
    return (struct wl_shell_surface *)wl_proxy_marshal_constructor((struct wl_proxy *)sh, 0, &wl_shell_surface_interface, NULL, surf);
}
static void surface_set_input_region(struct wl_surface *s, struct wl_region *r){
    wl_proxy_marshal((struct wl_proxy *)s, 5, r);
}
static void surface_attach(struct wl_surface *s, struct wl_buffer *b, int32_t x, int32_t y){
    wl_proxy_marshal((struct wl_proxy *)s, 1, b, x, y);
}
static void surface_damage(struct wl_surface *s, int32_t x, int32_t y, int32_t w, int32_t h){
    wl_proxy_marshal((struct wl_proxy *)s, 2, x, y, w, h);
}
static void surface_commit(struct wl_surface *s){ wl_proxy_marshal((struct wl_proxy *)s, 6); }
static void shell_surface_set_toplevel(struct wl_shell_surface *ss){ wl_proxy_marshal((struct wl_proxy *)ss, 3); }
static void shell_surface_set_title(struct wl_shell_surface *ss, const char *t){
    wl_proxy_marshal((struct wl_proxy *)ss, 8, t);
}
static void shell_surface_pong(struct wl_shell_surface *ss, uint32_t serial){
    wl_proxy_marshal((struct wl_proxy *)ss, 0, serial);
}

struct reg_listener {
    void (*global)(void *data, struct wl_registry *registry, uint32_t name, const char *interface, uint32_t version);
    void (*global_remove)(void *data, struct wl_registry *registry, uint32_t name);
};
struct ss_listener {
    void (*ping)(void *data, struct wl_shell_surface *ss, uint32_t serial);
    void (*configure)(void *data, struct wl_shell_surface *ss, uint32_t edges, int32_t w, int32_t h);
    void (*popup_done)(void *data, struct wl_shell_surface *ss);
};

static void on_global(void *data, struct wl_registry *reg, uint32_t name, const char *iface, uint32_t ver){
    (void)data;
    if(strcmp(iface, "wl_compositor")==0 && !COMP){
        COMP = (struct wl_compositor *)registry_bind(reg, name, &wl_compositor_interface, ver<4?ver:4, iface);
        logmsg("[wlbtn] bind compositor %u v%u\n", name, ver<4?ver:4);
    } else if(strcmp(iface, "wl_shm")==0 && !SHM){
        SHM = (struct wl_shm *)registry_bind(reg, name, &wl_shm_interface, 1, iface);
        logmsg("[wlbtn] bind shm %u\n", name);
    } else if(strcmp(iface, "wl_shell")==0 && !SHELL){
        SHELL = (struct wl_shell *)registry_bind(reg, name, &wl_shell_interface, 1, iface);
        logmsg("[wlbtn] bind shell %u\n", name);
    }
}
static void on_global_remove(void *data, struct wl_registry *reg, uint32_t name){
    (void)data; (void)reg; (void)name;
}
static void on_ping(void *data, struct wl_shell_surface *ss, uint32_t serial){
    (void)data;
    shell_surface_pong(ss, serial);
    if(D) wl_display_flush(D);
    logmsg("[wlbtn] ping %u\n", serial);
}
static void on_configure(void *data, struct wl_shell_surface *ss, uint32_t edges, int32_t w, int32_t h){
    (void)data; (void)ss; (void)edges; (void)w; (void)h;
}
static void on_popup_done(void *data, struct wl_shell_surface *ss){ (void)data; (void)ss; }

void __libc_csu_init(void){}
void __libc_csu_fini(void){}

int main(int argc, char **argv){
    const char *rawpath = argc>1 ? argv[1] : "/data/linuxplay/switch_btn_full.raw";
    signal(SIGPIPE, SIG_IGN);
    if(!getenv("XDG_RUNTIME_DIR")) setenv("XDG_RUNTIME_DIR", "/data/wayland", 1);
    if(!getenv("WAYLAND_DISPLAY")) setenv("WAYLAND_DISPLAY", "wayland-0", 1);

    int rawfd = open(rawpath, O_RDONLY);
    if(rawfd < 0){ logmsg("[wlbtn] open %s failed: %s\n", rawpath, strerror(errno)); return 1; }
    unsigned char *pix = malloc(BUF_SZ);
    if(!pix || read(rawfd, pix, BUF_SZ) != (ssize_t)BUF_SZ){
        logmsg("[wlbtn] read raw failed\n"); return 1;
    }
    close(rawfd);

    char tmpl[] = "/tmp/wlbtn-XXXXXX";
    int shmfd = mkstemp(tmpl);
    if(shmfd < 0){ logmsg("[wlbtn] mkstemp failed: %s\n", strerror(errno)); return 1; }
    unlink(tmpl);
    if(ftruncate(shmfd, BUF_SZ) < 0 || write_full(shmfd, pix, BUF_SZ) < 0){
        logmsg("[wlbtn] shm write failed: %s\n", strerror(errno)); return 1;
    }
    free(pix);

    D = wl_display_connect(NULL);
    if(!D){ logmsg("[wlbtn] wl_display_connect failed: %s\n", strerror(errno)); close(shmfd); return 1; }
    logmsg("[wlbtn] connected pid=%d\n", (int)getpid());

    struct wl_registry *reg = display_get_registry(D);
    if(!reg){ logmsg("[wlbtn] get_registry failed\n"); return 1; }

    static struct reg_listener rl;
    rl.global = on_global;
    rl.global_remove = on_global_remove;
    if(wl_proxy_add_listener((struct wl_proxy *)reg, (void (**)(void))&rl, NULL) < 0){
        logmsg("[wlbtn] add registry listener failed\n"); return 1;
    }
    if(wl_display_roundtrip(D) < 0){
        logmsg("[wlbtn] roundtrip failed errno=%d\n", errno); return 1;
    }
    if(!COMP || !SHM || !SHELL){
        logmsg("[wlbtn] missing globals comp=%p shm=%p shell=%p\n", (void*)COMP, (void*)SHM, (void*)SHELL);
        return 2;
    }
    // second roundtrip to make sure binds completed
    if(wl_display_roundtrip(D) < 0){
        logmsg("[wlbtn] roundtrip2 failed errno=%d\n", errno); return 1;
    }

    struct wl_region *hot = compositor_create_region(COMP);
    region_add(hot, HOT_X, HOT_Y, HOT_W, HOT_H);

    SURF = compositor_create_surface(COMP);
    if(!SURF){ logmsg("[wlbtn] create_surface failed\n"); return 1; }
    surface_set_input_region(SURF, hot);
    region_destroy(hot);

    SS = shell_get_shell_surface(SHELL, SURF);
    if(SS){
        static struct ss_listener sl;
        sl.ping = on_ping; sl.configure = on_configure; sl.popup_done = on_popup_done;
        wl_proxy_add_listener((struct wl_proxy *)SS, (void (**)(void))&sl, NULL);
        shell_surface_set_toplevel(SS);
    } else {
        logmsg("[wlbtn] get_shell_surface failed\n"); return 1;
    }

    POOL = shm_create_pool(SHM, shmfd, (int32_t)BUF_SZ);
    if(!POOL){ logmsg("[wlbtn] create_pool failed\n"); return 1; }
    BUF = pool_create_buffer(POOL, 0, W, H, STRIDE, SHM_FORMAT_ARGB8888);
    if(!BUF){ logmsg("[wlbtn] create_buffer failed\n"); return 1; }

    surface_attach(SURF, BUF, 0, 0);
    surface_damage(SURF, 0, 0, W, H);
    surface_commit(SURF);
    wl_display_flush(D);
    logmsg("[wlbtn] ready %dx%d hotspot=%d,%d,%d,%d\n", W, H, HOT_X, HOT_Y, HOT_W, HOT_H);

    while(wl_display_dispatch(D) != -1){}
    logmsg("[wlbtn] display closed err=%d\n", wl_display_get_error(D));
    return 1;
}
