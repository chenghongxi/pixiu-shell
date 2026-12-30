# Install OSC 7 for this login only. Never print control bytes from a pathname.
if [ -n "${BASH_VERSION-}" ]; then
    export PROMPT_COMMAND='export -n PROMPT_COMMAND; if [[ $PWD != *[[:cntrl:]]* ]]; then printf "\033]7;file://%s\007" "${PWD//%/%25}"; fi'
    exec "$BASH" -il
fi

# Zsh reads .zshenv before the user profile. Restore ZDOTDIR immediately.
_pixiu_dir=$(mktemp -d "${TMPDIR:-/tmp}/pixiu.XXXXXXXX" 2>/dev/null) || exec "$SHELL" -il
cat > "$_pixiu_dir/.zshenv" <<'PIXIU_ZSH'
command rm -f -- "$ZDOTDIR/.zshenv"
command rmdir -- "$ZDOTDIR"
if [[ -n ${_PIXIU_ZDOTDIR+x} ]]; then
    export ZDOTDIR=$_PIXIU_ZDOTDIR
    unset _PIXIU_ZDOTDIR
else
    unset ZDOTDIR
fi
[[ ! -r ${ZDOTDIR:-$HOME}/.zshenv ]] || source "${ZDOTDIR:-$HOME}/.zshenv"
_pixiu_directory() {
    if [[ $PWD != *[[:cntrl:]]* ]]; then
        printf '\033]7;file://%s\007' "${PWD//%/%25}"
    fi
}
precmd_functions+=(_pixiu_directory)
PIXIU_ZSH
if [[ -n ${ZDOTDIR+x} ]]; then export _PIXIU_ZDOTDIR=$ZDOTDIR; fi
export ZDOTDIR=$_pixiu_dir
exec "$SHELL" -il
