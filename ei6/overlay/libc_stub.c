/* Link-time stub for libc.so.6 (no symbol versions). At runtime the device's real libc.so.6 resolves these. */
void exit(int s){(void)s; for(;;){}}
void abort(void){for(;;){}}
void *malloc(unsigned long n){(void)n; return 0;}
void free(void *p){(void)p;}
int * __errno_location(void){ static int e; return &e; }
int open(const char *p, int f, ...){(void)p;(void)f; return -1;}
int close(int f){(void)f; return 0;}
long read(int f, void *b, unsigned long n){(void)f;(void)b;(void)n; return -1;}
long write(int f, const void *b, unsigned long n){(void)f;(void)b;(void)n; return -1;}
int unlink(const char *p){(void)p; return 0;}
int ftruncate(int f, long l){(void)f;(void)l; return 0;}
int mkstemp(char *t){(void)t; return -1;}
char *getenv(const char *n){(void)n; return 0;}
int setenv(const char *n, const char *v, int o){(void)n;(void)v;(void)o; return 0;}
int getpid(void){return 0;}
void *signal(int s, void *h){(void)s;(void)h; return 0;}
int strcmp(const char *a, const char *b){(void)a;(void)b; return 0;}
char *strerror(int e){(void)e; return "err";}
int vsnprintf(char *b, unsigned long n, const char *f, void *ap){(void)b;(void)n;(void)f;(void)ap; return 0;}
int __vsnprintf_chk(char *b, unsigned long n, int fl, unsigned long os, const char *f, void *ap){(void)b;(void)n;(void)fl;(void)os;(void)f;(void)ap; return 0;}
int __libc_start_main(void *main, int argc, char **argv, void *init, void *fini, void *rtld, void *stack){(void)main;(void)argc;(void)argv;(void)init;(void)fini;(void)rtld;(void)stack; return 0;}
void __stack_chk_fail(void){}
void __cxa_finalize(void *d){(void)d;}
void __libc_csu_init(void){}
void __libc_csu_fini(void){}
