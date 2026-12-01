/* SPDX-License-Identifier: Apache-2.0 */
/* Single-threaded Emscripten shim replacing WAMR posix_thread.c for wamrc-riscv32.wasm. */

#include "platform_api_vmcore.h"
#include "platform_api_extension.h"

int
os_thread_create_with_prio(korp_tid *tid, thread_start_routine_t start,
                           void *arg, unsigned int stack_size, int prio)
{
    (void)tid;
    (void)start;
    (void)arg;
    (void)stack_size;
    (void)prio;
    return BHT_ERROR;
}

int
os_thread_create(korp_tid *tid, thread_start_routine_t start, void *arg,
                 unsigned int stack_size)
{
    return os_thread_create_with_prio(tid, start, arg, stack_size, 0);
}

korp_tid
os_self_thread(void)
{
    return (korp_tid)1;
}

int
os_thread_join(korp_tid thread, void **retval)
{
    (void)thread;
    if (retval)
        *retval = NULL;
    return BHT_OK;
}

int
os_thread_detach(korp_tid thread)
{
    (void)thread;
    return BHT_OK;
}

void
os_thread_exit(void *retval)
{
    (void)retval;
}

int
os_mutex_init(korp_mutex *mutex)
{
    if (mutex)
        memset(mutex, 0, sizeof(*mutex));
    return BHT_OK;
}

int
os_recursive_mutex_init(korp_mutex *mutex)
{
    return os_mutex_init(mutex);
}

int
os_mutex_destroy(korp_mutex *mutex)
{
    (void)mutex;
    return BHT_OK;
}

int
os_mutex_lock(korp_mutex *mutex)
{
    (void)mutex;
    return BHT_OK;
}

int
os_mutex_unlock(korp_mutex *mutex)
{
    (void)mutex;
    return BHT_OK;
}

int
os_cond_init(korp_cond *cond)
{
    if (cond)
        memset(cond, 0, sizeof(*cond));
    return BHT_OK;
}

int
os_cond_destroy(korp_cond *cond)
{
    (void)cond;
    return BHT_OK;
}

int
os_cond_wait(korp_cond *cond, korp_mutex *mutex)
{
    (void)cond;
    (void)mutex;
    return BHT_OK;
}

int
os_cond_reltimedwait(korp_cond *cond, korp_mutex *mutex, uint64 useconds)
{
    (void)cond;
    (void)mutex;
    (void)useconds;
    return BHT_OK;
}

int
os_cond_signal(korp_cond *cond)
{
    (void)cond;
    return BHT_OK;
}

int
os_cond_broadcast(korp_cond *cond)
{
    (void)cond;
    return BHT_OK;
}

int
os_rwlock_init(korp_rwlock *lock)
{
    if (lock)
        memset(lock, 0, sizeof(*lock));
    return BHT_OK;
}

int
os_rwlock_rdlock(korp_rwlock *lock)
{
    (void)lock;
    return BHT_OK;
}

int
os_rwlock_wrlock(korp_rwlock *lock)
{
    (void)lock;
    return BHT_OK;
}

int
os_rwlock_unlock(korp_rwlock *lock)
{
    (void)lock;
    return BHT_OK;
}

int
os_rwlock_destroy(korp_rwlock *lock)
{
    (void)lock;
    return BHT_OK;
}

korp_sem *
os_sem_open(const char *name, int oflags, int mode, int val)
{
    (void)name;
    (void)oflags;
    (void)mode;
    (void)val;
    return NULL;
}

int
os_sem_close(korp_sem *sem)
{
    (void)sem;
    return BHT_OK;
}

int
os_sem_wait(korp_sem *sem)
{
    (void)sem;
    return BHT_OK;
}

int
os_sem_trywait(korp_sem *sem)
{
    (void)sem;
    return BHT_OK;
}

int
os_sem_post(korp_sem *sem)
{
    (void)sem;
    return BHT_OK;
}

int
os_sem_unlink(const char *name)
{
    (void)name;
    return BHT_OK;
}

uint8 *
os_thread_get_stack_boundary(void)
{
    /* Return NULL so WAMR skips native stack boundary checks during AOT compilation. */
    return NULL;
}

void
os_thread_jit_write_protect_np(bool enabled)
{
    (void)enabled;
}

int
os_thread_env_init(void)
{
    return BHT_OK;
}

void
os_thread_env_destroy(void)
{
}

bool
os_thread_env_inited(void)
{
    return true;
}
