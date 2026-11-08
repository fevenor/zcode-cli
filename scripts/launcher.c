#define _GNU_SOURCE
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <sys/file.h>
#include <fcntl.h>
#include <unistd.h>
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <limits.h>
#ifndef PAYLOAD_HASH
#error PAYLOAD_HASH required
#endif

static void die(const char *s) { perror(s); exit(1); }
static void pathjoin(char *out, const char *a, const char *b) {
    if (snprintf(out, PATH_MAX, "%s/%s", a, b) >= PATH_MAX) {
        fprintf(stderr, "z-cli: path too long\n"); exit(1);
    }
}
static void parents(const char *path) {
    char copy[PATH_MAX]; strcpy(copy, path);
    for (char *p = copy + 1; *p; p++) {
        if (*p != '/') continue;
        *p = 0;
        if (mkdir(copy, 0700) < 0 && errno != EEXIST) die(copy);
        *p = '/';
    }
}
static int private_directory(const char *path) {
    struct stat st;
    return lstat(path, &st) == 0 && S_ISDIR(st.st_mode) && st.st_uid == getuid() && !(st.st_mode & 077);
}
static int lockfile(const char *path, int flags) {
    int fd = open(path, O_RDWR | O_NOFOLLOW | flags, 0600);
    struct stat st;
    if (fd < 0) return -1;
    if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 077)) {
        close(fd); errno = EPERM; return -1;
    }
    return fd;
}
static int remove_tree(const char *path) {
    pid_t child = fork();
    if (child < 0) return -1;
    if (child == 0) { execl("/usr/bin/rm", "rm", "-rf", "--", path, (char *)NULL); _exit(127); }
    int status;
    while (waitpid(child, &status, 0) < 0) { if (errno != EINTR) return -1; }
    return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : -1;
}
static int hash_name(const char *name) {
    return strlen(name) == 64 && strspn(name, "0123456789abcdef") == 64;
}
/* The root lock serializes extraction and GC. A shared .use lock survives exec
 * for the whole Node lifetime, including idle TUI/ACP connections. */
static void prune(const char *root) {
    DIR *dir = opendir(root);
    if (!dir) return;
    struct dirent *entry;
    while ((entry = readdir(dir))) {
        if (!hash_name(entry->d_name) || !strcmp(entry->d_name, PAYLOAD_HASH)) continue;
        char path[PATH_MAX], use[PATH_MAX], ready[PATH_MAX];
        pathjoin(path, root, entry->d_name);
        if (!private_directory(path)) continue;
        pathjoin(ready, path, ".ready");
        pathjoin(use, path, ".use");
        if (access(ready, R_OK) != 0) continue;
        // No O_CREAT: pre-locking releases and unrelated files are never removed.
        int fd = lockfile(use, O_CLOEXEC);
        if (fd < 0) continue;
        if (flock(fd, LOCK_EX | LOCK_NB) == 0 && remove_tree(path) != 0)
            fprintf(stderr, "z-cli: could not remove unused cache %s\n", path);
        close(fd);
    }
    closedir(dir);
}
static void extract(const char *root, const char *app) {
    char stage[PATH_MAX]; pathjoin(stage, root, "extract-XXXXXX");
    if (!mkdtemp(stage)) die("mkdtemp");
    int fd = open("/proc/self/exe", O_RDONLY | O_CLOEXEC);
    if (fd < 0) die("open executable");
    off_t end = lseek(fd, 0, SEEK_END);
    uint64_t bytes = 0;
    if (end < 8 || pread(fd, &bytes, 8, end - 8) != 8 || bytes > (uint64_t)(end - 8)) die("payload footer");
    if (lseek(fd, end - 8 - (off_t)bytes, SEEK_SET) < 0) die("payload seek");
    int pipefd[2]; if (pipe(pipefd) < 0) die("pipe");
    pid_t child = fork(); if (child < 0) die("fork");
    if (child == 0) {
        close(pipefd[1]); dup2(pipefd[0], STDIN_FILENO); close(pipefd[0]); close(fd);
        execl("/usr/bin/tar", "tar", "-xzf", "-", "--no-same-owner", "-C", stage, (char *)NULL); _exit(127);
    }
    close(pipefd[0]);
    char buffer[65536];
    while (bytes) {
        size_t amount = bytes > sizeof(buffer) ? sizeof(buffer) : (size_t)bytes;
        ssize_t n = read(fd, buffer, amount);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) die("payload read");
        for (ssize_t pos = 0; pos < n;) {
            ssize_t written = write(pipefd[1], buffer + pos, n - pos);
            if (written < 0) { if (errno == EINTR) continue; die("extract write"); }
            pos += written;
        }
        bytes -= n;
    }
    close(fd); close(pipefd[1]);
    int status;
    while (waitpid(child, &status, 0) < 0) { if (errno != EINTR) die("wait tar"); }
    if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) {
        remove_tree(stage); fprintf(stderr, "z-cli: extraction failed\n"); exit(1);
    }
    char mark[PATH_MAX]; pathjoin(mark, stage, ".ready");
    int marker = open(mark, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (marker < 0) die("ready marker");
    close(marker);
    if (rename(stage, app) < 0) { remove_tree(stage); die("publish cache"); }
}
int main(int argc, char **argv) {
    umask(077);
    char root[PATH_MAX], app[PATH_MAX], path[PATH_MAX], entry[PATH_MAX];
    const char *cache = getenv("ZCLI_CACHE"), *xdg = getenv("XDG_CACHE_HOME");
    if (cache && *cache) {
        if (*cache != '/' || strlen(cache) >= PATH_MAX) {
            fprintf(stderr, "z-cli: ZCLI_CACHE must be an absolute path\n"); return 1;
        }
        strcpy(root, cache);
    } else if (xdg && *xdg == '/') pathjoin(root, xdg, "z-cli");
    else {
        const char *home = getenv("HOME");
        if (!home || *home != '/') { fprintf(stderr, "z-cli: HOME or an absolute cache path is required\n"); return 1; }
        pathjoin(path, home, ".cache"); pathjoin(root, path, "z-cli");
    }
    parents(root);
    if (mkdir(root, 0700) < 0 && errno != EEXIST) die(root);
    if (!private_directory(root)) { fprintf(stderr, "z-cli: cache must be an owned private directory: %s\n", root); return 1; }
    pathjoin(path, root, ".lock");
    int global = lockfile(path, O_CREAT | O_CLOEXEC);
    if (global < 0 || flock(global, LOCK_EX) < 0) die("cache lock");
    pathjoin(app, root, PAYLOAD_HASH);
    struct stat st;
    if (lstat(app, &st) == 0 && !private_directory(app)) { fprintf(stderr, "z-cli: unsafe extraction directory\n"); return 1; }
    pathjoin(path, app, ".ready");
    if (access(path, R_OK) != 0) extract(root, app);
    pathjoin(path, app, ".use");
    // Deliberately not CLOEXEC: kernel releases the shared lease when Node exits.
    int use = lockfile(path, O_CREAT);
    if (use < 0 || flock(use, LOCK_SH) < 0) die("cache usage lock");
    prune(root);
    close(global);
    pathjoin(path, app, "node"); pathjoin(entry, app, "app/dist/bin.js");
    char **args = calloc((size_t)argc + 2, sizeof(char *));
    if (!args) die("argv");
    args[0] = path; args[1] = entry;
    for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
    execv(path, args); die("bundled node");
    return 1;
}
