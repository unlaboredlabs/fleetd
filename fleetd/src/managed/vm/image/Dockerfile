# Builds the workspace machine's two files, its Linux (vmlinux) and its read-only root (root.squashfs), from pinned
# inputs: every download is checked against a SHA-256 that ./build.ts names, every package comes from Ubuntu as it was
# on one day, and no step reads the clock, so the same inputs give the same bytes (build.ts compares them with the
# checksums it keeps). Nothing here runs as part of the machine: `docker build --output` only takes the files out.
#
# The base, the day and the copy of that day's packages are the ones the agents' computers are built from
# (../../../sandbox/image/Dockerfile), so a command meets the same git, python and bun next to the agent as on its
# computer.
ARG BASE=scratch
FROM ${BASE} AS tools
ARG SNAPSHOT
ARG APT_URL
ARG APT_SHA256
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
ADD --checksum=sha256:${APT_SHA256} ${APT_URL} /tmp/fleetd-apt.tar
# apt reads the day's signed indexes from the copy, and a package the copy lacks from Ubuntu's archive, else from
# the day's snapshot: each is checked against the index either way.
RUN mkdir -p /apt/ubuntu && tar -xf /tmp/fleetd-apt.tar -C /apt/ubuntu && rm /tmp/fleetd-apt.tar \
 && rm -f /etc/apt/sources.list.d/* && : > /etc/apt/sources.list \
 && printf 'file:/apt/ubuntu/\tpriority:1\nhttp://archive.ubuntu.com/ubuntu/\tpriority:2 type:deb\nhttps://snapshot.ubuntu.com/ubuntu/%s/\tpriority:3 type:deb\n' "$SNAPSHOT" > /apt/mirrors \
 && printf 'Types: deb\nURIs: mirror+file:/apt/mirrors\nSuites: noble noble-updates noble-security\nComponents: main restricted universe multiverse\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\nTargets: Packages\n' > /etc/apt/sources.list.d/ubuntu.sources \
 && printf 'Acquire::Languages "none";\nAcquire::Retries "3";\n' > /etc/apt/apt.conf.d/zz-fleetd \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && apt-get install -y --no-install-recommends bc bison build-essential flex libelf-dev squashfs-tools unzip xz-utils

# The Linux: the kernel's own source, with only what kernel.config names.
FROM tools AS kernel
ARG KERNEL_URL
ARG KERNEL_SHA256
ARG EPOCH
ARG JOBS=2
ADD --checksum=sha256:${KERNEL_SHA256} ${KERNEL_URL} /src/linux.tar.xz
COPY image/kernel.config /src/kernel.config
RUN mkdir -p /src/linux /out && tar -xJf /src/linux.tar.xz -C /src/linux --strip-components=1 && cd /src/linux \
 && make KCONFIG_ALLCONFIG=/src/kernel.config allnoconfig >/dev/null \
 && dropped=$(grep -E '^CONFIG_' /src/kernel.config | grep -vxFf .config || true) \
 && { [ -z "$dropped" ] || { echo "kernel.config: the kernel dropped: $dropped" >&2; exit 1; }; } \
 && make -j"$JOBS" vmlinux KBUILD_BUILD_TIMESTAMP="@$EPOCH" KBUILD_BUILD_USER=fleetd KBUILD_BUILD_HOST=fleetd >/dev/null \
 && strip --strip-debug -o /out/vmlinux vmlinux && cp .config /out/kernel.config

# The two native programs: static, so a box needs nothing else to start them.
FROM tools AS native
COPY native/ /src/native/
RUN mkdir /out && for name in starter shell; do \
      gcc -static -O2 -Wall -Wextra -Werror -o /out/$name /src/native/$name.c && strip /out/$name || exit 1; \
    done

# The root: the packages and all they need, unpacked (no package is installed, none of their scripts run, and the
# machine has no package manager), then bun, node and gh at the computers' pins.
FROM tools AS root
ARG PACKAGES
ARG BUN_URL
ARG BUN_SHA256
ARG NODE_URL
ARG NODE_SHA256
ARG GH_URL
ARG GH_SHA256
ARG EPOCH
ADD --checksum=sha256:${BUN_SHA256} ${BUN_URL} /tmp/bun.zip
ADD --checksum=sha256:${NODE_SHA256} ${NODE_URL} /tmp/node.txz
ADD --checksum=sha256:${GH_SHA256} ${GH_URL} /tmp/gh.tgz
# `copy:` for the day's copy, since apt uses a `file:` package where it lies and would leave it out of /debs.
# Of libc-bin only the C.UTF-8 locale is unpacked, none of its programs: it is the locale every box is started in
# (LANG) and the one a coding program asks for by name, and without its files the C library falls back to bytes, so
# that bash warns before each command's own output and counts a letter of two bytes as two.
RUN mkdir -p /debs/partial /root-fs/usr/bin /root-fs/usr/sbin /root-fs/usr/lib /root-fs/usr/lib64 && : > /tmp/status \
 && sed -i 's|^file:|copy:|' /apt/mirrors && apt-get update \
 && for d in bin sbin lib lib64; do ln -s usr/$d /root-fs/$d; done \
 && apt-get -o Dir::State::status=/tmp/status -o Dir::Cache::archives=/debs install --download-only -y --no-install-recommends $PACKAGES libc-bin \
 && for deb in $(ls /debs/*.deb | LC_ALL=C sort); do \
      case "$deb" in */libc-bin_*) only=./usr/lib/locale/C.utf8 ;; *) only= ;; esac; \
      dpkg-deb --fsys-tarfile "$deb" | tar -x --keep-directory-symlink -C /root-fs $only || exit 1; \
    done \
 && [ -f /root-fs/usr/lib/locale/C.utf8/LC_CTYPE ]
COPY --from=native /out/ /root-fs/fleetd/
COPY --chmod=755 image/init /root-fs/fleetd/init
# What the packages' own scripts would have set up, as far as the machine needs it, and the few files of /etc that
# are ours: one user for every box (the walls between boxes are not the user), names looked up in files and then
# DNS, the resolver's servers written at start (/run), and git told not to trust what a shared folder's times say.
# Then everything the machine never reads goes, with perl (which git only needs for mail and other version systems)
# and the character sets beyond the built-in ones. Programs only the machine itself runs (not a box) move to
# /fleetd/bin, out of a command's reach. Every file gets one fixed time, so the same inputs give the same bytes.
RUN cd /root-fs \
 && unzip -q /tmp/bun.zip -d /tmp/bun && install -D -m 0755 /tmp/bun/bun-linux-x64/bun usr/local/bin/bun \
 && mkdir -p /tmp/node && tar -xJf /tmp/node.txz -C /tmp/node --strip-components=1 && install -m 0755 /tmp/node/bin/node usr/local/bin/node \
 && mkdir -p /tmp/gh && tar -xzf /tmp/gh.tgz -C /tmp/gh --strip-components=1 && install -m 0755 /tmp/gh/bin/gh usr/local/bin/gh \
 && mkdir -p etc/ssl/certs && cp /etc/ssl/certs/ca-certificates.crt etc/ssl/certs/ca-certificates.crt \
 && printf 'root:x:0:0:root:/root:/bin/bash\nfleetd:x:1000:1000:fleetd:/home/fleetd:/bin/bash\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n' > etc/passwd \
 && printf 'root:x:0:\nfleetd:x:1000:\nnogroup:x:65534:\n' > etc/group \
 && printf '127.0.0.1 localhost\n::1 localhost\n' > etc/hosts \
 && printf 'passwd: files\ngroup: files\nhosts: files dns\n' > etc/nsswitch.conf \
 && printf '[core]\n\tcheckStat = minimal\n\ttrustctime = false\n[safe]\n\tdirectory = *\n' > etc/gitconfig \
 && ln -sf /run/resolv.conf etc/resolv.conf \
 && ln -sf mawk usr/bin/awk && ln -sf less usr/bin/pager && ln -sf which.debianutils usr/bin/which \
 && ln -sf dash usr/bin/sh && [ -x usr/bin/dash ] \
 && mkdir -p fleetd/bin && for tool in ip nft socat mount umount mkfs.ext4 losetup; do \
      path=$(ls usr/sbin/$tool usr/bin/$tool 2>/dev/null | head -n 1); real=$(readlink -f "${path:-none}"); \
      case "$real" in /root-fs/usr/*) mv "$real" fleetd/bin/$tool ;; *) echo "the image lacks $tool" >&2; exit 1 ;; esac; \
    done \
 && rm -rf usr/sbin/* usr/share/doc usr/share/man usr/share/info usr/share/locale usr/share/lintian usr/share/bug \
      usr/share/bash-completion usr/share/zsh usr/share/common-licenses usr/share/perl5/Debconf usr/share/debconf \
      usr/lib/apt usr/lib/dpkg usr/share/dpkg usr/bin/apt* usr/bin/dpkg* usr/bin/debconf* usr/bin/update-alternatives \
      var etc/apt etc/dpkg etc/cron* etc/init.d etc/rc*.d etc/systemd usr/lib/systemd lib/systemd usr/games usr/include \
      usr/bin/perl* usr/share/perl* usr/lib/x86_64-linux-gnu/perl* usr/lib/x86_64-linux-gnu/libperl* usr/lib/x86_64-linux-gnu/gconv usr/bin/socat* usr/share/doc-base \
 && ldconfig -r /root-fs && rm -rf var \
 && find . -xdev -perm /6000 -type f -exec chmod ug-s {} + \
 && chmod 0755 fleetd/starter fleetd/shell fleetd/init \
 && mkdir -p proc sys dev run tmp data home root \
 && mkdir /out && mksquashfs /root-fs /out/root.squashfs -comp zstd -Xcompression-level 19 -b 16384 -all-root -no-xattrs \
      -mkfs-time "$EPOCH" -all-time "$EPOCH" -noappend -quiet -no-progress

# What is in the root and on which terms, beside it and not in it (so the root stays small): a line for each package
# unpacked, with its version and the source it was built from, and every package's copyright file with the licences
# they name, node's and gh's too. Whoever passes the image on passes these on with it.
FROM root AS notices
ARG EPOCH
RUN mkdir -p /notices/usr/share /out \
 && for deb in $(ls /debs/*.deb | LC_ALL=C sort); do \
      dpkg-deb -W --showformat='${Package} ${Version} ${source:Package} ${source:Version}\n' "$deb" >> /out/packages.txt \
      && dpkg-deb --fsys-tarfile "$deb" | tar -x -C /notices ./usr/share/doc || exit 1; \
    done \
 && find /notices/usr/share/doc -type f ! -name copyright -delete && find /notices/usr/share/doc -depth -type d -empty -delete \
 && [ -f /usr/share/common-licenses/GPL-2 ] && cp -a /usr/share/common-licenses /notices/usr/share/ \
 && install -D -m 0644 /tmp/node/LICENSE /notices/node/LICENSE && install -D -m 0644 /tmp/gh/LICENSE /notices/gh/LICENSE \
 && tar --sort=name --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner -cf /out/notices.tar -C /notices .

FROM scratch
COPY --from=kernel /out/vmlinux /out/kernel.config /
COPY --from=root /out/root.squashfs /
COPY --from=notices /out/packages.txt /out/notices.tar /
