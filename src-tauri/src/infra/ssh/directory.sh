# OSC 7 and optional command boundaries live only in this login.
if [ -n "${BASH_VERSION-}" ]; then
    PROMPT_COMMAND='export -n PROMPT_COMMAND; if [[ $PWD != *[[:cntrl:]]* ]]; then printf "\033]7;file://%s\007" "${PWD//%/%25}"; fi'
    if [[ $_pixiu_blocks == 1 ]] && (( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 404 )); then
        PROMPT_COMMAND='printf "\033]133;D;%d;pixiu\007" "$?"
            _pixiu_mark="\\[\\e]133;B;pixiu\\a\\]"
            [[ $PS1 == *"$_pixiu_mark" ]] || PS1+=$_pixiu_mark
            _pixiu_more="\\[\\e]133;B;more;pixiu\\a\\]"
            [[ ${PS2-} == *"$_pixiu_more" ]] || PS2+=$_pixiu_more
            _pixiu_start="\\e]133;C;pixiu\\a"
            [[ ${PS0-} == *"$_pixiu_start" ]] || PS0+=$_pixiu_start
            '"$PROMPT_COMMAND"
    fi
    export PROMPT_COMMAND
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
    local status_code=$?
    if [[ $_pixiu_blocks == 1 ]]; then
        printf '\033]133;D;%d;pixiu\007' "$status_code"
        local mark=$'%{\033]133;B;pixiu\007%}'
        [[ $PS1 == *"$mark" ]] || PS1+=$mark
        mark=$'%{\033]133;B;more;pixiu\007%}'
        [[ $PS2 == *"$mark" ]] || PS2+=$mark
    fi
    if [[ $PWD != *[[:cntrl:]]* ]]; then
        printf '\033]7;file://%s\007' "${PWD//%/%25}"
    fi
}
typeset +x _pixiu_blocks
precmd_functions=(_pixiu_directory $precmd_functions)
if [[ $_pixiu_blocks == 1 ]]; then
    _pixiu_start() { printf '\033]133;C;pixiu\007' }
    preexec_functions=(_pixiu_start $preexec_functions)
fi
PIXIU_ZSH
if [[ -n ${ZDOTDIR+x} ]]; then export _PIXIU_ZDOTDIR=$ZDOTDIR; fi
export ZDOTDIR=$_pixiu_dir
export _pixiu_blocks
exec "$SHELL" -il
