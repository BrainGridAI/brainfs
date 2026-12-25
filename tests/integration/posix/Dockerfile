# BFS-51 K3: the POSIX image of posix.test.ts and mount-posix-flags.test.ts. It holds fuse3, fsx of
# xfstests v2026.12.07 (ltp/fsx.c), pjdfstest at 85a8aea and the renameat2 helper.
FROM alpine:3.20

# pjdfstest names its files with `openssl md5`; without it every name is the same and
# namegen_len never ends.
RUN apk add --no-cache fuse3 attr openssl perl perl-utils build-base git linux-headers autoconf automake libtool

ARG XFSTESTS_TAG=v2026.12.07
ARG PJDFSTEST_COMMIT=85a8aea9e685999ef0540392fd80535f873d7ff7

# fsx writes its good copy (-P) only on a failure; the sed also writes it after a clean run, so the
# test can compare the SDK's bytes with fsx's own model of the file (AC6).
COPY fsx-config.h /build/cfg/config.h
RUN git clone --quiet --depth 1 --branch "$XFSTESTS_TAG" \
      https://git.kernel.org/pub/scm/fs/xfs/xfstests-dev.git /build/xfstests \
 && sed -i '/operations completed A-OK/a if (fsxgoodfd) { save_buffer(good_buf, file_size, fsxgoodfd); close(fsxgoodfd); }' \
      /build/xfstests/ltp/fsx.c \
 && gcc -O1 -D_GNU_SOURCE -I/build/cfg -I/build/xfstests/src -I/build/xfstests/include \
      -o /usr/local/bin/fsx /build/xfstests/ltp/fsx.c \
 && rm -rf /build/xfstests

RUN git clone --quiet https://github.com/pjd/pjdfstest.git /opt/pjdfstest \
 && cd /opt/pjdfstest \
 && git checkout --quiet "$PJDFSTEST_COMMIT" \
 && autoreconf -ifs \
 && ./configure --quiet \
 && make --quiet pjdfstest

COPY renameat2.c /build/renameat2.c
RUN gcc -O1 -pthread -o /usr/local/bin/renameat2 /build/renameat2.c
