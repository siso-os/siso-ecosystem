// macOS PG16 (mmap): a 56-byte System V PGShmemHeader survives SIGKILL.
// Visit only IDs recorded by this test harness, never enumerate the host's segments.
#include <dirent.h>
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/shm.h>
#include <sys/stat.h>
#include <unistd.h>

typedef struct {
    int32_t magic;
    pid_t postmaster;
    size_t total, free_offset;
    uint32_t dsm;
    void *index;
    dev_t device;
    ino_t inode;
} Header;
_Static_assert(sizeof(Header) == 56, "PG16 on macOS");

static int idle(const struct shmid_ds *s, pid_t pid) {
    return s->shm_segsz == sizeof(Header) && s->shm_nattch == 0 &&
           s->shm_perm.uid == getuid() && s->shm_perm.cuid == getuid() &&
           s->shm_cpid == pid && pid > 1 && kill(pid, 0) == -1 && errno == ESRCH;
}

// Look up the directory by identity, so even a moved PGDATA protects the marker.
static int by_inode(dev_t dev, ino_t ino, struct stat *st) {
    char path[80];
    snprintf(path, sizeof path, "/.vol/%d/%llu", dev, (unsigned long long)ino);
    return stat(path, st);
}

static void reap(const char *name, dev_t volume) {
    int id, pid, dev;
    unsigned long long ino;
    char extra;
    if (sscanf(name, "%d-%d-%d-%llu%c", &id, &pid, &dev, &ino, &extra) != 4 ||
        dev != volume || ino == 0 || id < 0) return;
    struct shmid_ds s;
    if (shmctl(id, IPC_STAT, &s) < 0) {
        if (errno == EINVAL || errno == EIDRM) unlink(name); // ordinary clean stop
        return;
    }
    if (!idle(&s, pid)) return;
    struct stat st;
    if (by_inode(dev, ino, &st) == 0 || errno != ENOENT) return;
    void *p = shmat(id, NULL, SHM_RDONLY);
    if (p == (void *)-1) return;
    Header h;
    memcpy(&h, p, sizeof h);
    if (shmdt(p) < 0 || h.magic != 679834894 || h.postmaster != pid ||
        h.device != dev || h.inode != ino || h.free_offset > h.total) return;
    if (shmctl(id, IPC_STAT, &s) == 0 && idle(&s, pid) && shmctl(id, IPC_RMID, NULL) == 0)
        unlink(name);
}

int main(void) {
    struct stat here, check;
    if (stat(".", &here) || here.st_uid != getuid() || (here.st_mode & 077) ||
        by_inode(here.st_dev, here.st_ino, &check) != 0 ||
        check.st_dev != here.st_dev || check.st_ino != here.st_ino) return 1;
    DIR *dir = opendir(".");
    if (!dir) return 1;
    struct dirent *entry;
    while ((entry = readdir(dir))) reap(entry->d_name, here.st_dev);
    closedir(dir);
    return 0;
}
