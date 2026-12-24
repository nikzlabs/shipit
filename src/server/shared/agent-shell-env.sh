# Sourced by the agent's shell before each command (docs/252-custom-models, "Keys stay out of the shell").
unset $SHIPIT_SHELL_UNSET SHIPIT_SHELL_UNSET
if [ -n "${SHIPIT_SHELL_ENV_NEXT-}" ]; then
  export "$SHIPIT_SHELL_ENV_VAR=$SHIPIT_SHELL_ENV_NEXT"
  unset SHIPIT_SHELL_ENV_VAR
  # eval: bash expands variables in BASH_ENV, so the project's path can hold some.
  eval "unset SHIPIT_SHELL_ENV_NEXT; . \"$SHIPIT_SHELL_ENV_NEXT\""
fi
