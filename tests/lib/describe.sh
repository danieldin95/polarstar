# Called by a suite before parsing credentials or installing cleanup traps.
# Only dispatch to known modules. A selector must never become a script path.
describe_modules() {
    local dir=$1 selected=$2 module
    shift 2
    for module in "$@"; do
        if [[ -z "$selected" || "$selected" == "$module" ]]; then
            printf '\n'
            bash "$dir/$module.sh" --describe || return 1
            if [[ -n "$selected" ]]; then return 0; fi
        fi
    done
    if [[ -n "$selected" ]]; then
        printf '可选场景  %s\n' "$*" >&2
        return 2
    fi
}
