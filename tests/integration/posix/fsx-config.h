/* BFS-51 K3: the config.h of xfstests' configure, for ltp/fsx.c alone on alpine (musl). */
#define HAVE_SYS_TYPES_H 1
#define HAVE_SYS_STAT_H 1
#define HAVE_SYS_STATVFS_H 1
#define HAVE_SYS_TIME_H 1
#define HAVE_SYS_IOCTL_H 1
#define HAVE_SYS_WAIT_H 1
#define HAVE_MALLOC_H 1
#define HAVE_DIRENT_H 1
#define HAVE_STDLIB_H 1
#define HAVE_UNISTD_H 1
#define HAVE_ERRNO_H 1
#define HAVE_STRING_H 1
#define HAVE_SYS_FCNTL_H 1
#define HAVE_TIME_H 1
#define HAVE_WAIT_H 1
#define HAVE_ERR_H 1
#define HAVE_SYS_MMAN_H 1
#define HAVE_LINUX_FALLOC_H 1
#include <assert.h>
#include <fcntl.h>
#include <getopt.h>
/* musl declares basename only in libgen.h; an undeclared one returns int and cuts the pointer. */
#include <libgen.h>
#include <linux/falloc.h>
#include <sys/param.h>
#ifndef FALLOC_FL_WRITE_ZEROES
#define FALLOC_FL_WRITE_ZEROES 0x80
#endif
