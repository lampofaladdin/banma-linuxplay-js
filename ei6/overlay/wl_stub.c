// Link-time stub ONLY; real libwayland-client.so on device resolves these.
const char wl_registry_interface[64];
const char wl_compositor_interface[64];
const char wl_surface_interface[64];
const char wl_region_interface[64];
const char wl_shm_interface[64];
const char wl_shm_pool_interface[64];
const char wl_buffer_interface[64];
const char wl_shell_interface[64];
const char wl_shell_surface_interface[64];
void *wl_display_connect(const char *n){return 0;}
void wl_display_disconnect(void *d){}
int wl_display_dispatch(void *d){return -1;}
int wl_display_roundtrip(void *d){return -1;}
int wl_display_flush(void *d){return -1;}
int wl_display_get_error(void *d){return 0;}
void *wl_proxy_marshal_constructor(void *p, unsigned o, void *i, ...){return 0;}
void wl_proxy_marshal(void *p, unsigned o, ...){}
int wl_proxy_add_listener(void *p, void (**i)(void), void *d){return 0;}
void wl_proxy_destroy(void *p){}
