/* SPDX-License-Identifier: MIT */
/*
 * genau eine datei unter /data/workspace importieren/exportieren oder ihre metadaten lesen.
 * aufruf (root für import, damit die datei 1000:1000 gehört; export/stat als uid 1000):
 *   llmchat-vm-file import RELATIVER_PFAD 0|1 ERWARTETE_GRÖSSE < stdin
 *   llmchat-vm-file export RELATIVER_PFAD > stdout
 *   llmchat-vm-file stat RELATIVER_PFAD > stdout
 * 0 = nicht überschreiben, 1 = nach vollständigem empfang atomar ersetzen.
 * exit: 0 ok, 1 pfad/ein-ausgabe-fehler, 2 usage, 3 über 50 mib, 4 ziel existiert,
 * 5 tatsächliche größe weicht von der erwarteten größe ab.
 * import gibt nichts aus; export gibt nur die rohen dateibytes aus. stat gibt nur
 * "SIZE MTIME_SEC MTIME_NSEC\n" aus und liest keine dateiinhalte. sha-256 und
 * generation errichtet der aufrufende worker. bei einem fehler nach teilweiser
 * export-ausgabe müssen die bytes verworfen werden. signal-handler entfernen
 * eine noch nicht veröffentlichte import-temporärdatei.
 *
 * jeder pfadbestandteil wird komponentenweise mit openat und O_NOFOLLOW über
 * einen dirfd geöffnet; es gibt kein open/openat auf einem ganzen workspace-pfad.
 * zielverzeichnisse müssen vorhanden sein. ., .., leere komponenten, absolute
 * pfade, symlinks und nicht reguläre dateien werden abgelehnt.
 * zum nativen test darf WORKSPACE_ROOT, KW_VM_UID und KW_VM_GID per -D überschrieben
 * werden; das produktions-binary verwendet immer die obigen feste vorgaben.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef WORKSPACE_ROOT
#define WORKSPACE_ROOT "/data/workspace"
#endif
#ifndef KW_VM_UID
#define KW_VM_UID 1000
#endif
#ifndef KW_VM_GID
#define KW_VM_GID 1000
#endif

#define MAX_BYTES (50u * 1024u * 1024u)
#define PATH_BUFFER 4096
#define TEMP_TRIES 100

static int signal_parent = -1;
static char signal_tmp[256];
static volatile sig_atomic_t signal_tmp_active;

static void remove_temp_on_signal(int sig)
{
    if (signal_parent >= 0 && signal_tmp_active)
        unlinkat(signal_parent, signal_tmp, 0);
    _exit(128 + sig);
}

static int install_signal_handlers(void)
{
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = remove_temp_on_signal;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGINT, &sa, NULL) < 0 ||
        sigaction(SIGTERM, &sa, NULL) < 0 ||
        sigaction(SIGHUP, &sa, NULL) < 0)
        return -1;
    return 0;
}

static int fail(const char *message)
{
    fprintf(stderr, "llmchat-vm-file: %s\n", message);
    return 1;
}

static int fail_errno(const char *what)
{
    int saved = errno;
    fprintf(stderr, "llmchat-vm-file: %s: %s\n", what, strerror(saved));
    return saved == EEXIST ? 4 : 1;
}

static bool valid_component(const char *start, size_t length)
{
    if (length == 0)
        return false;
    if (length == 1 && start[0] == '.')
        return false;
    if (length == 2 && start[0] == '.' && start[1] == '.')
        return false;
    return true;
}

static bool valid_path(const char *path)
{
    const char *part = path;
    const char *p = path;
    if (!*path || *path == '/' || path[strlen(path) - 1] == '/' ||
        strlen(path) >= PATH_BUFFER)
        return false;
    for (;;) {
        if (*p == '/' || *p == '\0') {
            if (!valid_component(part, (size_t)(p - part)))
                return false;
            if (*p == '\0')
                return true;
            part = p + 1;
        }
        p++;
    }
}

/* öffnet das bestehende elternverzeichnis und liefert den letzten komponentennamen. */
static int open_parent(const char *path, char *leaf, size_t leaf_size)
{
    char buffer[PATH_BUFFER];
    char *last, *part;
    int fd = -1;

    if (!valid_path(path)) {
        errno = EINVAL;
        return -1;
    }
    memcpy(buffer, path, strlen(path) + 1);
    last = strrchr(buffer, '/');
    if (last) {
        if (snprintf(leaf, leaf_size, "%s", last + 1) >= (int)leaf_size) {
            errno = ENAMETOOLONG;
            return -1;
        }
        *last = '\0';
        part = buffer;
    } else {
        if (snprintf(leaf, leaf_size, "%s", buffer) >= (int)leaf_size) {
            errno = ENAMETOOLONG;
            return -1;
        }
        part = NULL;
    }

    fd = open(WORKSPACE_ROOT, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0)
        return -1;
    while (part && *part) {
        char *slash = strchr(part, '/');
        int next;
        if (slash)
            *slash = '\0';
        next = openat(fd, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (next < 0) {
            int saved = errno;
            close(fd);
            errno = saved;
            return -1;
        }
        close(fd);
        fd = next;
        if (!slash)
            break;
        part = slash + 1;
    }
    return fd;
}

static int write_all(int fd, const uint8_t *bytes, size_t length)
{
    while (length) {
        ssize_t n = write(fd, bytes, length);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        if (n == 0) {
            errno = EIO;
            return -1;
        }
        bytes += n;
        length -= (size_t)n;
    }
    return 0;
}

static int close_and_cleanup(int parent, int file, int result)
{
    int saved = errno;
    if (file >= 0)
        close(file);
    if (signal_tmp_active && parent >= 0)
        unlinkat(parent, signal_tmp, 0);
    signal_tmp_active = 0;
    if (parent >= 0)
        close(parent);
    errno = saved;
    return result;
}

static bool parse_expected_size(const char *text, size_t *expected)
{
    size_t value = 0;

    if (!*text)
        return false;
    for (; *text; text++) {
        unsigned int digit;
        if (*text < '0' || *text > '9')
            return false;
        digit = (unsigned int)(*text - '0');
        if (value > (MAX_BYTES - digit) / 10u)
            return false;
        value = value * 10u + digit;
    }
    *expected = value;
    return true;
}

static int import_file(const char *path, bool overwrite, size_t expected_size)
{
    char leaf[256];
    int parent = -1, file = -1, result = 1;
    struct stat st;
    uint8_t buffer[65536];
    size_t total = 0;
    unsigned int attempt;

    parent = open_parent(path, leaf, sizeof(leaf));
    if (parent < 0)
        return fail_errno(path);
    signal_parent = parent;
    if (install_signal_handlers() < 0) {
        result = fail_errno("sigaction");
        goto out;
    }

    if (fstatat(parent, leaf, &st, AT_SYMLINK_NOFOLLOW) == 0) {
        if (!overwrite) {
            errno = EEXIST;
            result = fail_errno(leaf);
            goto out;
        }
        if (!S_ISREG(st.st_mode)) {
            result = fail("target exists and is not a regular file");
            goto out;
        }
    } else if (errno != ENOENT) {
        result = fail_errno(leaf);
        goto out;
    }

    for (attempt = 0; attempt < TEMP_TRIES; attempt++) {
        char name[256];
        snprintf(name, sizeof(name), ".llmchat-vm-import-%ld-%u.tmp",
                 (long)getpid(), attempt);
        file = openat(parent, name,
                      O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (file >= 0) {
            snprintf(signal_tmp, sizeof(signal_tmp), "%s", name);
            signal_tmp_active = 1;
            break;
        }
        if (errno != EEXIST) {
            result = fail_errno("temporary file");
            goto out;
        }
    }
    if (file < 0) {
        result = fail("cannot allocate a unique temporary file");
        goto out;
    }

    for (;;) {
        ssize_t n = read(STDIN_FILENO, buffer, sizeof(buffer));
        if (n < 0) {
            if (errno == EINTR)
                continue;
            result = fail_errno("stdin");
            goto out;
        }
        if (n == 0)
            break;
        if ((size_t)n > MAX_BYTES - total) {
            result = fail("input exceeds 50 MiB");
            result = 3;
            goto out;
        }
        if (write_all(file, buffer, (size_t)n) < 0) {
            result = fail_errno("temporary file write");
            goto out;
        }
        total += (size_t)n;
    }
    if (total != expected_size) {
        result = fail(total < expected_size ? "input ended before expected size" :
                      "input exceeds expected size");
        result = 5;
        goto out;
    }
    if (fchown(file, KW_VM_UID, KW_VM_GID) < 0 || fchmod(file, 0600) < 0 ||
        fsync(file) < 0) {
        result = fail_errno("temporary file metadata/sync");
        goto out;
    }
    if (close(file) < 0) {
        file = -1;
        result = fail_errno("temporary file close");
        goto out;
    }
    file = -1;

    if (overwrite) {
        if (renameat(parent, signal_tmp, parent, leaf) < 0) {
            result = fail_errno("atomic replace");
            goto out;
        }
        signal_tmp_active = 0; /* der alte temporärname ist durch rename verschwunden. */
    } else {
        /* link+unlink veröffentlicht exklusiv und atomar, ohne renameat2 vorauszusetzen. */
        if (linkat(parent, signal_tmp, parent, leaf, 0) < 0) {
            result = fail_errno("exclusive publish");
            goto out;
        }
        if (unlinkat(parent, signal_tmp, 0) < 0) {
            result = fail_errno("remove published temporary name");
            goto out;
        }
        signal_tmp_active = 0;
    }
    if (fsync(parent) < 0) {
        result = fail_errno("parent directory sync");
        goto out;
    }
    result = 0;

out:
    signal_parent = -1;
    return close_and_cleanup(parent, file, result);
}

static int export_file(const char *path)
{
    char leaf[256];
    int parent = -1, file = -1, result = 1;
    struct stat st;
    uint8_t buffer[65536];
    size_t total = 0;

    parent = open_parent(path, leaf, sizeof(leaf));
    if (parent < 0)
        return fail_errno(path);
    file = openat(parent, leaf, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (file < 0) {
        result = fail_errno(leaf);
        goto out;
    }
    if (fstat(file, &st) < 0) {
        result = fail_errno("fstat");
        goto out;
    }
    if (!S_ISREG(st.st_mode)) {
        result = fail("source is not a regular file");
        goto out;
    }
    if (st.st_size < 0 || (uintmax_t)st.st_size > MAX_BYTES) {
        result = fail("source exceeds 50 MiB");
        result = 3;
        goto out;
    }

    for (;;) {
        ssize_t n = read(file, buffer, sizeof(buffer));
        if (n < 0) {
            if (errno == EINTR)
                continue;
            result = fail_errno("source read");
            goto out;
        }
        if (n == 0)
            break;
        if ((size_t)n > MAX_BYTES - total) {
            result = fail("source grew beyond 50 MiB");
            result = 3;
            goto out;
        }
        if (write_all(STDOUT_FILENO, buffer, (size_t)n) < 0) {
            result = fail_errno("stdout");
            goto out;
        }
        total += (size_t)n;
    }
    result = 0;

out:
    return close_and_cleanup(parent, file, result);
}

static int stat_file(const char *path)
{
    char leaf[256];
    int parent = -1, file = -1, result = 1;
    struct stat st;

    parent = open_parent(path, leaf, sizeof(leaf));
    if (parent < 0)
        return fail_errno(path);
    file = openat(parent, leaf, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (file < 0) {
        result = fail_errno(leaf);
        goto out;
    }
    if (fstat(file, &st) < 0) {
        result = fail_errno("fstat");
        goto out;
    }
    if (!S_ISREG(st.st_mode)) {
        result = fail("source is not a regular file");
        goto out;
    }
    if (st.st_size < 0 || (uintmax_t)st.st_size > MAX_BYTES) {
        result = fail("source exceeds 50 MiB");
        result = 3;
        goto out;
    }
    if (dprintf(STDOUT_FILENO, "%" PRIuMAX " %" PRIdMAX " %ld\n",
                (uintmax_t)st.st_size, (intmax_t)st.st_mtim.tv_sec,
                (long)st.st_mtim.tv_nsec) < 0) {
        result = fail_errno("stdout");
        goto out;
    }
    result = 0;

out:
    return close_and_cleanup(parent, file, result);
}

static int usage(void)
{
    fprintf(stderr,
            "usage: llmchat-vm-file import RELATIVE_PATH 0|1 EXPECTED_SIZE < input\n"
            "       llmchat-vm-file export RELATIVE_PATH > output\n"
            "       llmchat-vm-file stat RELATIVE_PATH > metadata\n");
    return 2;
}

int main(int argc, char **argv)
{
    if (argc == 5 && strcmp(argv[1], "import") == 0) {
        size_t expected_size;
        bool overwrite;
        if (strcmp(argv[3], "0") == 0)
            overwrite = false;
        else if (strcmp(argv[3], "1") == 0)
            overwrite = true;
        else
            return usage();
        if (!parse_expected_size(argv[4], &expected_size))
            return usage();
        return import_file(argv[2], overwrite, expected_size);
    }
    if (argc == 3 && strcmp(argv[1], "export") == 0)
        return export_file(argv[2]);
    if (argc == 3 && strcmp(argv[1], "stat") == 0)
        return stat_file(argv[2]);
    return usage();
}
