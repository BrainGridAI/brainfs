/*
 * BFS-51 R4: the system calls the POSIX tests make on the mount, with the result as an errno name.
 *
 *   renameat2 rename <from> <to> <flags>   one renameat2 call; prints 0 or the errno name
 *   renameat2 race <dir> <rounds>          AC33: O_EXCL create of <dir>/b against
 *                                          renameat2(<dir>/a, <dir>/b, RENAME_NOREPLACE)
 *   renameat2 enospc <file> <call>         AC9: open, dup, write 2 MiB through the first descriptor,
 *                                          then <call> (fsync, fdatasync, close) on each descriptor
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1 << 0)
#endif

static const char *errname(int e) {
  switch (e) {
  case 0: return "0";
  case EEXIST: return "EEXIST";
  case EINVAL: return "EINVAL";
  case ENOENT: return "ENOENT";
  case ENOSPC: return "ENOSPC";
  case EBADF: return "EBADF";
  case EIO: return "EIO";
  case EPERM: return "EPERM";
  case ENOSYS: return "ENOSYS";
  default: return strerror(e);
  }
}

static int do_rename(const char *from, const char *to, unsigned flags) {
  long rc = syscall(SYS_renameat2, AT_FDCWD, from, AT_FDCWD, to, flags);
  return rc == 0 ? 0 : errno;
}

struct race { char a[4096]; char b[4096]; int create_rc; int rename_rc; pthread_barrier_t *go; };

static void *creator(void *arg) {
  struct race *r = arg;
  pthread_barrier_wait(r->go);
  int fd = open(r->b, O_CREAT | O_EXCL | O_WRONLY, 0644);
  if (fd < 0) { r->create_rc = errno; return NULL; }
  r->create_rc = (write(fd, "created", 7) == 7) ? 0 : errno;
  close(fd);
  return NULL;
}

static void *renamer(void *arg) {
  struct race *r = arg;
  pthread_barrier_wait(r->go);
  r->rename_rc = do_rename(r->a, r->b, RENAME_NOREPLACE);
  return NULL;
}

static int race(const char *dir, int rounds) {
  for (int i = 0; i < rounds; i++) {
    struct race r = {0};
    pthread_barrier_t go;
    snprintf(r.a, sizeof r.a, "%s/a", dir);
    snprintf(r.b, sizeof r.b, "%s/b", dir);
    unlink(r.b);
    int fd = open(r.a, O_CREAT | O_TRUNC | O_WRONLY, 0644);
    if (fd < 0 || write(fd, "source", 6) != 6) { perror("setup"); return 2; }
    close(fd);
    pthread_barrier_init(&go, NULL, 2);
    r.go = &go;
    pthread_t t1, t2;
    pthread_create(&t1, NULL, creator, &r);
    pthread_create(&t2, NULL, renamer, &r);
    pthread_join(t1, NULL);
    pthread_join(t2, NULL);
    pthread_barrier_destroy(&go);
    char buf[16] = {0};
    int bfd = open(r.b, O_RDONLY);
    ssize_t n = bfd < 0 ? -1 : read(bfd, buf, sizeof buf - 1);
    if (bfd >= 0) close(bfd);
    int afd = open(r.a, O_RDONLY);
    char abuf[16] = {0};
    ssize_t an = afd < 0 ? -1 : read(afd, abuf, sizeof abuf - 1);
    if (afd >= 0) close(afd);
    /* round, create result, rename result, b content, a content (or -) */
    printf("%d %s %s %s %s\n", i, errname(r.create_rc), errname(r.rename_rc),
           n < 0 ? "-" : buf, an < 0 ? "-" : abuf);
    unlink(r.a);
    unlink(r.b);
  }
  return 0;
}

static int call(const char *what, int fd) {
  int rc;
  if (strcmp(what, "fsync") == 0) rc = fsync(fd);
  else if (strcmp(what, "fdatasync") == 0) rc = fdatasync(fd);
  else rc = close(fd);
  return rc == 0 ? 0 : errno;
}

static int enospc(const char *file, const char *what) {
  int fd = open(file, O_CREAT | O_TRUNC | O_WRONLY, 0644);
  if (fd < 0) { printf("open %s\n", errname(errno)); return 2; }
  int dupfd = dup(fd);
  static char chunk[65536];
  memset(chunk, 'x', sizeof chunk);
  int first_write_error = 0;
  for (int i = 0; i < 32; i++) {
    if (write(fd, chunk, sizeof chunk) < 0 && first_write_error == 0) first_write_error = errno;
  }
  int first = call(what, fd);
  int second = call(what, dupfd);
  printf("write %s first %s second %s\n", errname(first_write_error), errname(first), errname(second));
  if (strcmp(what, "close") != 0) { close(fd); close(dupfd); }
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 5 && strcmp(argv[1], "rename") == 0) {
    printf("%s\n", errname(do_rename(argv[2], argv[3], (unsigned)strtoul(argv[4], NULL, 0))));
    return 0;
  }
  if (argc == 4 && strcmp(argv[1], "race") == 0) return race(argv[2], atoi(argv[3]));
  if (argc == 4 && strcmp(argv[1], "enospc") == 0) return enospc(argv[2], argv[3]);
  fprintf(stderr, "usage: renameat2 rename|race|enospc ...\n");
  return 2;
}
