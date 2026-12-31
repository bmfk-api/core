import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { DEFAULT_SERVER_TEMPLATE, DEPLOYER_SITE_TEMPLATE, UPSTREAM_TEMPLATE, fillTemplate } from "./NginxTemplates";
import type { TPrepStep } from "./ServerPrep";

// Root's part of the deployer's work with nginx. nginx reads its configs as root, so whoever can write one and have it
// reloaded can make root write any file (access_log, error_log) — and every app the deployer starts runs as the
// deployer's user. So the folder is root's, and the deployer changes it only through the script below, with sudo:
// names, ports and domains go in, fixed templates come out, and what `nginx -t` refuses is taken back.

/** One per deployer's user: a deployer can't touch the folder of another one on the same server. */
export const nginxHelperPath = (user: string) => `/usr/local/sbin/bmfk-nginx-${user}`;

export interface INginxRoot { user: string, dir: string, nginx: string, systemctl: string }

// A template inside a shell here-document: everything literal but the arguments put in for its markers.
const heredoc = (template: string, args: Record<string, string>) => fillTemplate(template.replace(/[\\$`]/g, "\\$&"), args);
const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function nginxHelperScript(r: INginxRoot): string {
    return `#!/bin/sh
# Written by bmfk (deployer-init, nginx-init) for the deployer of the user ${r.user}. Root's part of its work with nginx:
#
#   site <folder> <project> <upstream> <port> "<domain> …"      sends the project's traffic to 127.0.0.1:<port>;
#                                                               makes its site when there is none ("-": no domain)
#   deployer <folder> <name> <port> <domain> <base path> <MB>   makes the deployer's own site
#
# Nothing else gets into the configs. A site that is there is never changed: it is the administrator's.
# When nginx refuses the result, or can't be reloaded, everything is put back.
LC_ALL=C; PATH=/usr/sbin:/usr/bin:/sbin:/bin; export LC_ALL PATH
umask 022
DIR=${quoted(r.dir)}
NGINX=${quoted(r.nginx)}
SYSTEMCTL=${quoted(r.systemctl)}

fail() { echo "bmfk-nginx: $*" >&2; exit 1; }

# <value> <what it is>
check_name() {
    case "$1" in ''|[!A-Za-z0-9_]*|*[!A-Za-z0-9._-]*) fail "$2: not allowed" ;; esac
    [ \${#1} -le 128 ] || fail "$2: too long"
}
check_port() {
    case "$1" in ''|0*|*[!0-9]*) fail "port: not a number" ;; esac
    { [ \${#1} -le 5 ] && [ "$1" -le 65535 ]; } || fail "port: 1-65535"
}
check_domains() {
    case "$1" in ''|*[!A-Za-z0-9._*\\ -]*) fail "domain: not allowed" ;; esac
    [ \${#1} -le 1000 ] || fail "domain: too long"
    found=
    set -f
    for d in $1; do
        found=\${d#"*."}
        case "$found" in ''|*'*'*|[.-]*|*[.-]|*..*) fail "domain: not allowed" ;; esac
    done
    set +f
    [ -n "$found" ] || fail "domain: not allowed"
}

# TMP: a file being written. MADE: the site made by this run. OLD: the upstream as it was; NEW: it was replaced.
TMP=; MADE=; OLD=; NEW=; DONE=
finish() {
    if [ -z "$DONE" ]; then
        if [ -n "$MADE" ]; then rm -f "$MADE"; fi
        if [ -n "$NEW" ] && [ -n "$OLD" ]; then mv -f "$OLD" "$UP"; OLD=
        elif [ -n "$NEW" ]; then rm -f "$UP"; fi
    fi
    rm -f "$TMP" "$OLD"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM
new_file() { mktemp "$DIR/.bmfk.XXXXXX" || fail "can't write to $DIR"; }
# What comes on stdin becomes the file $1, whole or not at all.
put() {
    TMP=$(new_file) || exit 1
    { cat > "$TMP" && chmod 644 "$TMP" && mv -f "$TMP" "$1"; } || fail "can't write $1"
    TMP=
}

[ "\${2-}" = "$DIR" ] || fail "only for $DIR"
{ [ -d "$DIR" ] && [ ! -L "$DIR" ] && [ -O "$DIR" ]; } || fail "$DIR must be a folder of root"
exec 9> "$DIR/.lock" || fail "can't write to $DIR"
if command -v flock > /dev/null; then flock -w 30 9 || fail "busy"; fi

CONF="$DIR/\${3-}.server.conf"; UP="$DIR/\${3-}.upstream.conf"
case "\${1-}" in
site)
    [ $# -eq 6 ] || fail "site: 5 arguments"
    check_name "$3" project; check_name "$4" upstream; check_port "$5"
    [ "$6" = - ] || check_domains "$6"
    if [ ! -e "$CONF" ]; then
        [ "$6" != - ] || fail "no domain for the site of $3"
        MADE=$CONF
        put "$CONF" <<BMFK_END
${heredoc(DEFAULT_SERVER_TEMPLATE, { DOMAIN: "$6", UPSTREAM: "$4" })}BMFK_END
    fi
    if [ -e "$UP" ]; then OLD=$(new_file) || exit 1; cp -p "$UP" "$OLD" || fail "can't read $UP"; fi
    NEW=1
    put "$UP" <<BMFK_END
${heredoc(UPSTREAM_TEMPLATE, { PORT: "$5", UPSTREAM: "$4" })}BMFK_END
    ;;
deployer)
    [ $# -eq 7 ] || fail "deployer: 6 arguments"
    check_name "$3" name; check_port "$4"; check_domains "$5"
    case "$6" in /|/*/) ;; *) fail "base path: /…/" ;; esac
    case "$6" in *[!A-Za-z0-9._/-]*|*//*|*..*) fail "base path: not allowed" ;; esac
    case "$7" in ''|0*|*[!0-9]*) fail "MB: not a number" ;; esac
    [ \${#7} -le 6 ] || fail "MB: too large"
    [ ! -e "$CONF" ] || fail "$CONF is there already: change it by hand, or remove it first"
    MADE=$CONF
    put "$CONF" <<BMFK_END
${heredoc(DEPLOYER_SITE_TEMPLATE, { PORT: "$4", DOMAIN: "$5", BASE: "$6", MAX_MB: "$7" })}BMFK_END
    ;;
*) fail "site or deployer" ;;
esac

OUT=$("$NGINX" -t 2>&1) || fail "$OUT"
OUT=$("$SYSTEMCTL" reload nginx 2>&1) || fail "$OUT"
DONE=1
`;
}

export const nginxSudoers = (r: INginxRoot) =>
    `# bmfk: the deployer's work with nginx. The reload alone is for projects that have it in bluegreen.on_switch.\n` +
    `${r.user} ALL=(root) NOPASSWD: ${nginxHelperPath(r.user)}, ${r.systemctl} reload nginx\n`;

/** Why the folder can't be root's own, or null. `root`: the uid it is to belong to (another one in tests). */
export function nginxDirProblem(dir: string, root = 0): string | null {
    if (!/^(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/.test(dir)) return "a full path: /…, letters, digits, '.', '_', '-'";
    const stat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
    // Whoever may change a folder on the way could put another one in its place.
    for (let p = path.dirname(dir); ; p = path.dirname(p)) {
        const s = stat(p);
        if (s && !s.isDirectory()) return `${p} is not a folder`;   // a symlink too
        if (s && ((s.uid !== 0 && s.uid !== root) || ((s.mode & 0o022) && !(s.mode & 0o1000)))) return `${p} can be changed by others than root`;
        if (p === "/") break;
    }
    const own = stat(dir);
    if (!own) return null;
    if (!own.isDirectory()) return `${dir} is not a folder`;
    const odd = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).find(e => !e.isFile() && !e.isDirectory());
    return odd ? `${path.join(odd.parentPath, odd.name)} is not a plain file: put the file itself there, not a link to it, or take it away` : null;
}

const nameOf = (uid: number) => spawnSync("id", ["-nu", String(uid)], { encoding: "utf-8" }).stdout?.trim() || `uid ${uid}`;

/** What to say before the folder becomes root's: the files others than root wrote, and whose deployer is shut out by it. Empty: none. */
export function nginxTakeover(dir: string, user: string): string[] {
    if (!fs.existsSync(dir)) return [];
    const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
        .map(e => path.join(e.parentPath, e.name)).filter(f => fs.lstatSync(f).uid !== 0).sort();
    const others = [...new Set(files.map(f => fs.lstatSync(f).uid))].map(nameOf).filter(name => name !== user);
    return !files.length ? [] : [
        "Not written by root so far. nginx does as root what they say: look through them first (access_log, error_log, include):",
        ...files.map(f => "    " + f),
        ...others.map(name => `A deployer that runs as ${name} can't change them afterwards, unless nginx-init is run for ${name} too (1.7.1 or later).`),
    ];
}

const includes = (conf: string, dir: string) =>
    new RegExp(`(^|[;{}])\\s*include\\s+["']?${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/+\\*`, "m").test(conf);

/** The file that has to be made for nginx to read the folder, or null: it reads it already, or there is no conf.d. */
export function nginxInclude(nginx: string, dir: string, warn: (text: string) => void, confD = "/etc/nginx/conf.d"): string | null {
    if (includes(spawnSync(nginx, ["-T"], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 }).stdout ?? "", dir)) return null;
    if (fs.existsSync(confD)) return path.join(confD, `bmfk-${path.basename(dir)}.conf`);
    warn(`no ${confD}: add  include ${dir}/*.conf;  to the http block of nginx.conf yourself`);
    return null;
}

/** What root does for nginx, in order. `include`: the file in conf.d that includes the folder, or null. */
export function nginxSteps(r: INginxRoot, include: string | null): TPrepStep[] {
    return [
        { cmd: ["install", "-d", "-m", "755", "-o", "root", "-g", "root", r.dir] },
        // What the deployer's user wrote there before (up to 1.6 the folder was the user's).
        { cmd: ["chown", "-Rh", "root:root", r.dir] },
        { cmd: ["chmod", "-R", "go-w", r.dir] },
        ...(include ? [{ file: include, content: `# bmfk: the configs of the deployer's projects\ninclude ${r.dir}/*.conf;\n`, mode: 0o644 }] : []),
        { cmd: [r.nginx, "-t"], ...(include ? { undo: include } : {}) },
        { file: nginxHelperPath(r.user), content: nginxHelperScript(r), mode: 0o755 },
        { file: path.join("/etc/sudoers.d", `bmfk-${r.user}-nginx`), content: nginxSudoers(r), mode: 0o440, check: ["visudo", "-cf"] },
    ];
}
