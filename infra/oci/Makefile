.PHONY: help env-file-private init reinit init-local validate test plan rebuild apply destroy state-backup migrate-state \
        lock-probe kubeconfig ssh output output-public-ip

OWNER_ALIAS ?=
CONFIRM_APPLY ?=
CONFIRM_DESTROY ?=

# OWNER_ALIAS reaches the shell from several recipes below -- TF_VAR_FLAGS,
# OCI_STATE_KEY, and the CONFIRM_* hint messages -- so it is validated once
# here, at parse time, before any of them can expand it. Quoting each call site
# is not enough: single quotes stop `foo; rm -rf /` but not an embedded
# apostrophe, and `x'; touch /tmp/pwned; echo '` closes the generated quote and
# runs while the shell is still building terraform's argv. Terraform's own
# `^[a-z][a-z0-9]{2,10}$` validation cannot help, because it never sees a
# malformed invocation.
#
# The check is an allowlist implemented without a shell -- handing the value to
# `$(shell ...)` to test it would be the same injection under another name.
# Every permitted character is substituted away; whatever is left is rejected.
# `$` and `#` are handled separately, before the fold, for the reason spelled
# out at that check; whitespace, including a newline, is rejected first.
#
# Division of labour: this guard owns shell safety (the character set),
# variables.tf owns correctness (length, leading letter, the 15-character OCI
# DNS label ceiling). Terraform can enforce the second only once the first
# guarantees it is handed the value the operator actually typed.
override OWNER_ALIAS_ALLOWED := a b c d e f g h i j k l m n o p q r s t u v w x y z \
                       0 1 2 3 4 5 6 7 8 9

# Read the *raw* text with $(value ...), never the variable itself. A variable
# set on the command line is recursively expanded, so the first check that
# merely reads it is already
# too late: `make oci-infra-plan OWNER_ALIAS='$$(shell touch /tmp/pwned)'` runs the
# command inside $(words ...) itself, before a single character has been
# inspected. Reproduced in a scratch makefile -- the file appeared and
# TF_VAR_FLAGS came out empty, because $(shell ...) expands to nothing, so the
# guard reported success on a value it had already executed.
override OCI_STATE_KEY_ALLOWED := a b c d e f g h i j k l m n o p q r s t u v w x y z \
  0 1 2 3 4 5 6 7 8 9 - . _ /

override OWNER_ALIAS_RAW := $(value OWNER_ALIAS)

ifneq ($(OWNER_ALIAS_RAW),)
ifneq ($(words $(OWNER_ALIAS_RAW)),1)
$(error OWNER_ALIAS must not contain whitespace (got: '$(OWNER_ALIAS_RAW)'))
endif
# `$$` and `#` are rejected here rather than by the fold below, because the
# fold is built with $(eval), which re-parses its argument as makefile text.
# A surviving `$$` would be expanded at that point after all, and a `#` would
# comment out the rest of the generated line -- leaving the residue empty and
# the value approved.
ifneq ($(findstring $$,$(OWNER_ALIAS_RAW)),)
$(error OWNER_ALIAS must be lowercase alphanumeric; it contains a '$$')
endif
ifneq ($(findstring \#,$(OWNER_ALIAS_RAW)),)
$(error OWNER_ALIAS must be lowercase alphanumeric; it contains a hash character)
endif
override OWNER_ALIAS_RESIDUE := $(OWNER_ALIAS_RAW)
$(foreach c,$(OWNER_ALIAS_ALLOWED),\
  $(eval override OWNER_ALIAS_RESIDUE := $$(subst $(c),,$(OWNER_ALIAS_RESIDUE))))
ifneq ($(OWNER_ALIAS_RESIDUE),)
$(error OWNER_ALIAS must be lowercase alphanumeric; rejected: $(OWNER_ALIAS_RESIDUE))
endif
endif

# Everything downstream uses OWNER_ALIAS_RAW, the value the allowlist actually
# vetted. Referencing the original variable would expand it again at every use
# site.
#
# Single-quoted as a second barrier, so a future edit that loosens the guard
# above does not immediately hand an unquoted value to the shell.
#
# `override` for the same reason the residues and alphabets above carry it,
# and this is the last variable in the chain that was still missing it: the
# recipes expand this value *unquoted* into a shell command line, so without
# it the alias allowlist vets OWNER_ALIAS and the command line then supplies
# the flags directly --
#
#   make oci-infra-plan OWNER_ALIAS=jdoe TF_VAR_FLAGS='-var owner_alias=alice; ...'
#
# which both plans a different owner than the one validated and runs whatever
# follows the semicolon. Nothing documents this as an operator knob; it is
# derived from OWNER_ALIAS_RAW and has no other legitimate source.
override TF_VAR_FLAGS := $(if $(OWNER_ALIAS_RAW),-var owner_alias='$(OWNER_ALIAS_RAW)',)

# The confirmation tokens get no allowlist -- they are free-form by design --
# so they must never be interpolated into recipe text. `CONFIRM_APPLY='x";
# touch /tmp/pwned; echo "'` closes the generated quote and runs before the
# comparison happens. $(value ...) keeps make from expanding them, and
# exporting a simply-expanded variable puts the stored text into the child
# environment verbatim, so the recipes below compare shell variables.
override CONFIRM_APPLY_RAW   := $(value CONFIRM_APPLY)
override CONFIRM_DESTROY_RAW := $(value CONFIRM_DESTROY)
export CONFIRM_APPLY_RAW
export CONFIRM_DESTROY_RAW

# The same allowlist the two guards above apply by hand, factored out because
# OWNER_ALIAS and OCI_STATE_KEY are not the only values that reach a shell.
# Every backend setting below is interpolated into a recipe -- into
# terraform's double-quoted -backend-config arguments, into the endpoint URL,
# into the lock probe's curl URL -- and the two channels they arrive on are
# exactly the two the guards above exist for. Both attacks were reproduced
# against recipes copied from this file:
#
#   OCI_STATE_NAMESPACE='$$(shell touch /tmp/pwned)'  runs while
#   OCI_STATE_ENDPOINT expands -- a command-line assignment is a recursive
#   variable, so the reference *is* the execution;
#
#   OCI_STATE_BUCKET='x"; touch /tmp/pwned; echo "'  closes the double quote
#   the recipe wrote and runs the rest as its own command.
#
# .oci-backend.env is the channel that makes this worth vetting rather than
# trusting: it is an operator-edited file make reads with no other validation.
#
# $(value ...) throughout, never the variable itself: reading a recursive
# variable expands it, so any check that reads before it rejects has already
# run whatever it was trying to refuse.
override OCI_SAFE_ALNUM := a b c d e f g h i j k l m n o p q r s t u v w x y z \
                  A B C D E F G H I J K L M N O P Q R S T U V W X Y Z \
                  0 1 2 3 4 5 6 7 8 9
override OCI_SAFE_NAME := $(OCI_SAFE_ALNUM) - . _
override OCI_SAFE_PATH := $(OCI_SAFE_NAME) /
override OCI_SAFE_URL  := $(OCI_SAFE_PATH) :

# $(1) variable name, $(2) permitted characters, $(3) human description,
# $(4) the name to print if it differs from $(1) -- the endpoint is checked
# through a holding variable the operator never typed, and an error naming
# that one would send them looking for a setting that does not exist.
# `$$` and `#` go first for the reason the OWNER_ALIAS guard spells out: the
# fold is built with $(eval), which re-parses its argument as makefile text.
define assert_shell_safe
ifneq ($$(findstring $$$$,$$(value $(1))),)
$$(error $(if $(4),$(4),$(1)) must be $(3); it contains a '$$$$')
endif
ifneq ($$(findstring \#,$$(value $(1))),)
$$(error $(if $(4),$(4),$(1)) must be $(3); it contains a hash character)
endif
ifneq ($$(strip $$(value $(1))),)
ifneq ($$(words $$(value $(1))),1)
$$(error $(if $(4),$(4),$(1)) must be a single whitespace-free value (got: '$$(value $(1))'))
endif
endif
override $(1)_RESIDUE := $$(value $(1))
$$(foreach c,$(2),$$(eval override $(1)_RESIDUE := $$$$(subst $$(c),,$$($(1)_RESIDUE))))
ifneq ($$($(1)_RESIDUE),)
$$(error $(if $(4),$(4),$(1)) must be $(3); rejected: $$($(1)_RESIDUE))
endif
endef

# S3-compatible backend against a Cloudflare R2 bucket, so the state outlives
# the OCI tenancy it describes. Populate .oci-backend.env from
# .oci-backend.env.example; it is gitignored and holds the R2 API token's
# access key pair.
OCI_BACKEND_ENV_FILE ?= .oci-backend.env
# The pre-R2 settings (OCI Object Storage namespace, bucket and Customer Secret
# Key), kept only for migrate-state to read the old state from. Rolling back
# is `reinit` with OCI_BACKEND_ENV_FILE pointing at it.
OCI_LEGACY_BACKEND_ENV_FILE ?= .oci-backend.env.legacy

# Vetted before the read below rather than beside the others, because the
# expansion that names the file happens there: a `$(shell ...)` in the path
# would run at that point, before any guard placed after it could speak.
$(eval $(call assert_shell_safe,OCI_BACKEND_ENV_FILE,$(OCI_SAFE_PATH),a path of alphanumerics plus -._/))
$(eval $(call assert_shell_safe,OCI_LEGACY_BACKEND_ENV_FILE,$(OCI_SAFE_PATH),a path of alphanumerics plus -._/))

OCI_STATE_BUCKET     ?=
# The Cloudflare account that owns the bucket; the endpoint is composed from
# it below. Not a secret, but it reaches a command line, so it is vetted.
R2_ACCOUNT_ID        ?=
# OCI Object Storage namespace: set only in the legacy file, where it composes
# the old endpoint for migrate-state and for a rollback.
OCI_STATE_NAMESPACE  ?=
# Empty means `auto` for R2 (the only region R2 accepts) and eu-frankfurt-1
# for the legacy OCI bucket; resolved below once both are known.
OCI_STATE_REGION     ?=
# No shared fallback on an empty alias. The key used to fall back to
# sre-simulator-free.tfstate, so two operators who both forgot OWNER_ALIAS
# landed on one state object and the second apply proposed destroying the
# first one's box -- a hazard the README documented instead of removing.
#
# The alias is the only thing allowed to name the state object. An override
# that *disagrees* with it was the same hazard wearing the guard's uniform:
# `oci-infra-init OWNER_ALIAS=jdoe` then
# `oci-infra-plan OWNER_ALIAS=alice OCI_STATE_KEY=jdoe-free-sre-simulator.tfstate`
# satisfied the state-owner check below while TF_VAR_FLAGS still carried
# owner_alias=alice, so terraform planned alice's names against jdoe's state
# and applying that plan reads as a destroy. Sharing a key on purpose is
# still available -- by sharing the alias, which is the identity the plan uses
# too, so the two halves cannot drift apart again.
override OCI_STATE_KEY_DERIVED := $(if $(OWNER_ALIAS_RAW),$(OWNER_ALIAS_RAW)-free-sre-simulator.tfstate,)

# `$(value ...)` for the same reason OWNER_ALIAS gets it, one variable over:
# a command-line assignment is a *recursive* variable, so the first reference
# expands it. `$(strip $(OCI_STATE_KEY))` inside the old parse-time `ifeq`
# was that first reference, and
# `make oci-infra-plan OWNER_ALIAS=alice OCI_STATE_KEY='$$(shell touch /tmp/pwned)'`
# ran the command while make was still deciding whether to refuse the value.
# Reproduced in a scratch makefile: the file appeared and the guard reported
# the key as `injected`. $(value ...) captures the text unexpanded; the checks
# below read that text and nothing ever expands it.
#
# `origin` rather than emptiness, because `OCI_STATE_KEY=` on the command line
# is *set* and empty, which is not the same as unset: it used to leave the key
# empty while the alias was set, and every comparison that skips an empty key
# then walked the state-owner check.
ifeq ($(origin OCI_STATE_KEY),undefined)
override OCI_STATE_KEY_GIVEN :=
override OCI_STATE_KEY_IS_SET :=
else
override OCI_STATE_KEY_GIVEN := $(value OCI_STATE_KEY)
override OCI_STATE_KEY_IS_SET := yes
endif

ifneq ($(OCI_STATE_KEY_IS_SET),)
# `$$` and `#` are rejected before the allowlist fold, not by it: the fold is
# built with $(eval), which re-parses its argument as makefile text, so a
# surviving `$$` would be expanded after all and a `#` would comment out the
# rest of the generated line -- leaving an empty residue and an approved
# value. Same ordering as the OWNER_ALIAS guard above, for the same reason.
ifneq ($(findstring $$,$(OCI_STATE_KEY_GIVEN)),)
$(error OCI_STATE_KEY must be a literal object key; contains '$$')
endif
ifneq ($(findstring \#,$(OCI_STATE_KEY_GIVEN)),)
$(error OCI_STATE_KEY must be a literal object key; contains a hash character)
endif
ifneq ($(words $(OCI_STATE_KEY_GIVEN)),1)
$(error OCI_STATE_KEY must be a single whitespace-free object key (got: '$(OCI_STATE_KEY_GIVEN)'))
endif
override OCI_STATE_KEY_RESIDUE := $(OCI_STATE_KEY_GIVEN)
$(foreach c,$(OCI_STATE_KEY_ALLOWED),\
  $(eval override OCI_STATE_KEY_RESIDUE := $$(subst $(c),,$(OCI_STATE_KEY_RESIDUE))))
ifneq ($(OCI_STATE_KEY_RESIDUE),)
$(error OCI_STATE_KEY must be lowercase alphanumeric plus -._/; rejected: $(OCI_STATE_KEY_RESIDUE))
endif
endif

# Only refused when an alias is present. Unset on both is the no-backend path
# (`init-local`, which `make test-infra` runs), and there the per-target
# OWNER_ALIAS guard speaks first with a clearer message.
ifneq ($(OWNER_ALIAS_RAW),)
ifneq ($(OCI_STATE_KEY_IS_SET),)
ifneq ($(OCI_STATE_KEY_GIVEN),$(OCI_STATE_KEY_DERIVED))
$(error OCI_STATE_KEY='$(OCI_STATE_KEY_GIVEN)' disagrees with \
OWNER_ALIAS='$(OWNER_ALIAS_RAW)', which derives \
'$(OCI_STATE_KEY_DERIVED)'. terraform would be handed owner_alias=$(OWNER_ALIAS_RAW) \
against the other key's state, and applying that plan reads as a destroy of \
whatever it describes. Leave OCI_STATE_KEY unset, or change OWNER_ALIAS to \
the alias that owns the key)
endif
endif
endif

# An explicit key with no alias names a state object nothing else in this run
# can be checked against: TF_VAR_FLAGS is empty, so terraform prompts for
# owner_alias and the answer need not be the one that key belongs to.
ifeq ($(OWNER_ALIAS_RAW),)
ifneq ($(OCI_STATE_KEY_IS_SET),)
$(error OCI_STATE_KEY='$(OCI_STATE_KEY_GIVEN)' was set without OWNER_ALIAS. \
The key is derived from the alias so that the state object and the variables \
in the plan cannot name different operators; set OWNER_ALIAS instead)
endif
endif

# Read as data. `-include` would *execute* it.
#
# .oci-backend.env is makefile syntax to `-include`, so a line reading
# `OCI_STATE_BUCKET := $(shell curl ... | sh)` runs while make is reading the
# include -- before any guard below can speak, and `$(value ...)` afterwards
# then vets the harmless leftover rather than the text that ran. Reproduced
# against the previous version of this file: a single `:=` line created a
# canary during `make -n oci-infra-plan`, with every guard below still reporting
# the value as clean. Vetting the values of an included file is vetting the
# wrong thing; the file has to stop being makefile text.
#
# sed reads it as lines instead. The contents are an argument to a program,
# never anything make or a shell parses, so `#` still starts a comment, a
# commented-out line stays commented out, and a `$` is just a character. The
# path is the one part of this that make does expand, which is why it is
# vetted above.
#
# The narrowing is deliberate: the include could define *any* make variable,
# and now only the keys bound below are read. Those are the ones the file is
# documented to carry.
# One regex, two readers: the extractor below and the refusal beside it have
# to agree on what an assignment looks like, and a second copy would be the
# one that goes stale. \2 is the key and \3 the value; \1 is the optional
# `export`, which an operator who reached for shell habits may well have
# written, and \4 a trailing comment, which `-include` also allowed.
#
# The value is whitespace-free by construction, so `KEY=two words` fails to
# match and is refused below rather than quietly bound to `two`. A value with
# a space in it cannot survive the rest of this file anyway -- every guarded
# value is checked for being a single word -- and being told so by line number
# beats finding a truncated bucket name in a terraform command.
override OCI_DOTENV_LINE := ^[[:blank:]]*(export[[:blank:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:blank:]]*=[[:blank:]]*([^[:blank:]\#]*)([[:blank:]]+\#.*)?[[:blank:]]*$$

# GNU make exports command-line and environment variables, and from 4.4 every
# exported variable is expanded into the environment of each $(shell ...)
# call. The .oci-backend.env read below is the first such call, so a
# `OCI_STATE_NAMESPACE='$$(shell ...)'` would run there, before its guard.
# Recipes read these values through $(...) expansion, never the environment.
# Only variables that arrived from outside are unexported: `unexport` on an
# undefined name defines it, which would defeat the `?=` and $(origin) checks.
$(foreach v,OCI_STATE_KEY OCI_STATE_BUCKET R2_ACCOUNT_ID OCI_STATE_NAMESPACE OCI_STATE_REGION \
  OCI_STATE_ENDPOINT STATE_BACKUP_STAMP,\
  $(if $(filter command% environment%,$(origin $(v))),$(eval unexport $(v))))

ifneq ($(wildcard $(OCI_BACKEND_ENV_FILE)),)
override OCI_BACKEND_ENV_TEXT := $(shell tr -d '\r' < $(OCI_BACKEND_ENV_FILE) | \
  sed -n -E -e 's/$(OCI_DOTENV_LINE)/\2=\3/p')
# Anything that is neither blank, a comment, nor an assignment is refused by
# line number rather than dropped. Under `-include` such a line did something
# -- a target, a conditional, an `include` of its own -- so ignoring it now
# would turn a file that used to work into one that half works. Numbers only:
# echoing the line back would be putting the file's text into make's own.
override OCI_BACKEND_ENV_BAD := $(shell tr -d '\r' < $(OCI_BACKEND_ENV_FILE) | \
  grep -n -E -v -e '^[[:blank:]]*(\#|$$)' -e '$(OCI_DOTENV_LINE)' | \
  cut -d: -f1 | tr '\n' ' ')
ifneq ($(strip $(OCI_BACKEND_ENV_BAD)),)
$(error $(OCI_BACKEND_ENV_FILE) is read as KEY=VALUE lines, not as a makefile; \
line(s) $(strip $(OCI_BACKEND_ENV_BAD)) are neither blank, a comment, nor an \
assignment. `KEY := value` is a makefile assignment, not a dotenv one)
endif
endif

override dotenv_value = $(patsubst $(1)=%,%,$(filter $(1)=%,$(OCI_BACKEND_ENV_TEXT)))

# $(1) is a key name and never a value: the generated line *calls* for the
# value rather than carrying it, so nothing out of the file is ever pasted
# into makefile text for $(eval) to re-parse.
#
# The command line still wins, and the file still beats the environment --
# the precedence `-include` had. A repeated key is refused rather than
# resolved: make would take the last one without saying so, and an operator
# who left an old bucket above a new one would be pointed at the wrong state.
define dotenv_bind
ifneq ($$(word 2,$$(filter $(1)=%,$$(OCI_BACKEND_ENV_TEXT))),)
$$(error $(1) is set more than once in $$(OCI_BACKEND_ENV_FILE); remove the \
duplicate rather than relying on which one wins)
endif
ifeq ($$(filter command line override,$$(origin $(1))),)
# Presence in the file, not a non-empty value -- `KEY=` is set-and-empty,
# which is not unset, the same distinction OCI_STATE_ENDPOINT already makes
# below. Keying this on emptiness meant an operator who blanked a line to
# clear an ambient value got the ambient value anyway: the file is documented
# to beat the environment, and silently not doing so points oci-infra-init at a
# bucket the file was edited to take away. Binding the empty value instead
# hands the decision to the target, which refuses a missing bucket by name.
ifneq ($$(filter $(1)=%,$$(OCI_BACKEND_ENV_TEXT)),)
$(1) := $$(call dotenv_value,$(1))
endif
endif
endef

$(eval $(call dotenv_bind,OCI_STATE_BUCKET))
$(eval $(call dotenv_bind,R2_ACCOUNT_ID))
$(eval $(call dotenv_bind,OCI_STATE_NAMESPACE))
$(eval $(call dotenv_bind,OCI_STATE_REGION))
$(eval $(call dotenv_bind,OCI_STATE_ENDPOINT))
$(eval $(call dotenv_bind,AWS_ACCESS_KEY_ID))
$(eval $(call dotenv_bind,AWS_SECRET_ACCESS_KEY))

# After the bind, so the file's values are vetted too -- that is the whole
# point, since the file is the channel with no other check on it. Parse time
# still, so nothing has reached a shell yet: recipes expand when they run.
#
# AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY are deliberately *not* in this
# list. They are exported into terraform's environment rather than
# interpolated into a command line, so no quoting of theirs is ever parsed by
# a shell, and a secret has no business being constrained to an alphabet.
$(eval $(call assert_shell_safe,OCI_STATE_BUCKET,$(OCI_SAFE_NAME),alphanumeric plus -._))
$(eval $(call assert_shell_safe,R2_ACCOUNT_ID,$(OCI_SAFE_ALNUM),alphanumeric))
$(eval $(call assert_shell_safe,OCI_STATE_NAMESPACE,$(OCI_SAFE_NAME),alphanumeric plus -._))
$(eval $(call assert_shell_safe,OCI_STATE_REGION,$(OCI_SAFE_NAME),alphanumeric plus -._))

# Assigned after the include, and from the alias rather than from any of the
# channels above: .oci-backend.env is an operator-edited file that make reads
# without any of the parse-time validation the command line just went
# through, so a key set there would otherwise reach the shell interpolation in
# oci-infra-init unvetted. The allowlist makes this value safe to interpolate.
override OCI_STATE_KEY := $(OCI_STATE_KEY_DERIVED)

# Binding a value only creates a make variable, and make exports nothing it
# did not inherit. Terraform's S3 backend reads its credentials from the *environment*,
# so without these two lines .oci-backend.env is read and then ignored, and
# oci-infra-init fails with a credentials error that points nowhere near the file
# that was supposed to supply them. Exporting an unset variable is a no-op, so
# an ambient AWS profile still works.
export AWS_ACCESS_KEY_ID
export AWS_SECRET_ACCESS_KEY

# backend.tf's skip_s3_checksum removes the SHA256 checksum Terraform asks for,
# but not the AWS SDK's own default full-object CRC32 -- measured on Terraform
# 1.16.3, PutObject still carries x-amz-checksum-crc32 with the flag set. This
# is the SDK switch that removes it. R2 lists full-object checksums as
# CRC-64/NVME only (CRC-32 and SHA-256 are composite-only there), and OCI's S3
# shim rejected the header outright, so both backends this file can point at
# are reasons to want it gone. Overridable, because the day the bucket honours
# the header this becomes an unnecessary weakening of an integrity check.
AWS_REQUEST_CHECKSUM_CALCULATION ?= when_required
export AWS_REQUEST_CHECKSUM_CALCULATION

# Which backend the file describes is read from which key it sets: an R2
# account ID, or the legacy OCI namespace. Both at once is refused rather than
# resolved, because the answer decides which bucket the state is written to --
# the usual way to get there is adding R2_ACCOUNT_ID to the old file instead of
# moving that file to $(OCI_LEGACY_BACKEND_ENV_FILE).
ifneq ($(and $(R2_ACCOUNT_ID),$(OCI_STATE_NAMESPACE)),)
$(error $(OCI_BACKEND_ENV_FILE) sets both R2_ACCOUNT_ID and OCI_STATE_NAMESPACE. \
R2 settings belong in $(OCI_BACKEND_ENV_FILE); move the old OCI Object Storage \
settings to $(OCI_LEGACY_BACKEND_ENV_FILE), which migrate-state reads)
endif

# R2 has a single region, `auto`. The legacy OCI bucket keeps its old default.
override OCI_STATE_REGION := $(if $(OCI_STATE_REGION),$(OCI_STATE_REGION),$(if $(OCI_STATE_NAMESPACE),eu-frankfurt-1,auto))

# The endpoint is the one value that cannot be checked where it is written:
# its default *is* a `$(...)` reference, so the `$$` rejection every other
# guarded value gets would refuse this file's own text. Split instead --
# whatever the operator supplied is vetted on its own, and the default is
# composed afterwards, simply-expanded, out of values that have already
# passed. `origin` rather than emptiness, because `OCI_STATE_ENDPOINT=` is
# set-and-empty, which is not unset. An explicit endpoint is also how an R2
# bucket created with a jurisdiction is reached:
# https://<account_id>.eu.r2.cloudflarestorage.com.
ifeq ($(origin OCI_STATE_ENDPOINT),undefined)
override OCI_STATE_ENDPOINT_GIVEN :=
else
override OCI_STATE_ENDPOINT_GIVEN := $(value OCI_STATE_ENDPOINT)
endif
$(eval $(call assert_shell_safe,OCI_STATE_ENDPOINT_GIVEN,$(OCI_SAFE_URL),a URL of alphanumerics plus -._/:,OCI_STATE_ENDPOINT))

override OCI_STATE_ENDPOINT := $(strip \
  $(if $(OCI_STATE_ENDPOINT_GIVEN),$(OCI_STATE_ENDPOINT_GIVEN),\
  $(if $(R2_ACCOUNT_ID),https://$(R2_ACCOUNT_ID).r2.cloudflarestorage.com,\
  $(if $(OCI_STATE_NAMESPACE),https://$(OCI_STATE_NAMESPACE).compat.objectstorage.$(OCI_STATE_REGION).oraclecloud.com,))))

# R2 has no object versioning, so the bucket cannot give back a state that a
# bad apply overwrote. apply, destroy and migrate-state therefore pull the
# current state into this directory first, one timestamped file per run, mode
# 0600 (state carries the box's addresses and OCIDs). Gitignored.
override STATE_BACKUP_DIR := .state-backups

# The timestamp names the backup file, which is interpolated into a recipe, so
# a caller-supplied one (migrate-state passes its own to the sub-make that
# reads the legacy bucket, so both halves agree on the path) is vetted like
# every other value. The default is a `$(shell ...)`, hence the split. The
# random suffix keeps two runs in the same second (a scripted plan-and-apply
# hit exactly that) from colliding; the backup refuses to overwrite an
# existing file rather than lose one.
ifeq ($(origin STATE_BACKUP_STAMP),undefined)
override STATE_BACKUP_STAMP := $(shell date -u +%Y%m%dT%H%M%SZ)-$(shell od -An -N3 -tx1 /dev/urandom | tr -d ' \n')
else
override STATE_BACKUP_STAMP_GIVEN := $(value STATE_BACKUP_STAMP)
$(eval $(call assert_shell_safe,STATE_BACKUP_STAMP_GIVEN,$(OCI_SAFE_NAME),alphanumeric plus -._,STATE_BACKUP_STAMP))
override STATE_BACKUP_STAMP := $(STATE_BACKUP_STAMP_GIVEN)
endif
override STATE_BACKUP_FILE := $(STATE_BACKUP_DIR)/$(patsubst %.tfstate,%,$(OCI_STATE_KEY))-$(STATE_BACKUP_STAMP).tfstate

# A non-empty OWNER_ALIAS is not the same claim as the *right* OWNER_ALIAS.
# `init` is the only target that records the state object key -- terraform
# writes the merged backend config, key included, to
# .terraform/terraform.tfstate -- and every later target reads that recording
# back rather than anything on the command line. So
# `oci-infra-init OWNER_ALIAS=jdoe` followed by `oci-infra-plan OWNER_ALIAS=alice`
# plans alice's resources against jdoe's state, and oci-infra-apply then applies
# that plan, which for a state describing jdoe's box reads as a destroy.
#
# Silent when nothing is recorded: `init-local` runs
# `terraform init -backend=false`, which writes no .terraform/terraform.tfstate
# at all (verified), and that path is the documented way to validate with no
# state. Silent too when OCI_STATE_KEY is empty, so the OWNER_ALIAS guard in
# each recipe keeps its own clearer message.
#
# The reader splits on commas and braces before matching, so it works whether
# terraform writes that file pretty-printed (it does today, 1.16.3) or
# compact. Anchoring on a whole `"key"` token is what keeps sse_customer_key,
# kms_key_id and workspace_key_prefix out of the match. A key containing a
# comma would be read truncated and refuse -- fail closed, which is the right
# direction for a guard nobody wants to be clever.
define assert_state_key_matches
	@recorded=$$(tr ',{}' '\n\n\n' < .terraform/terraform.tfstate 2>/dev/null \
		| sed -n 's/^[[:space:]]*"key"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
		| head -1); \
	if [ -n "$(OCI_STATE_KEY)" ] && [ -n "$$recorded" ] && \
	   [ "$$recorded" != "$(OCI_STATE_KEY)" ]; then \
		echo "REFUSED: this working copy is initialized against another state key."; \
		echo "  .terraform/ is bound to: $$recorded"; \
		echo "  OWNER_ALIAS expects:     $(OCI_STATE_KEY)"; \
		echo "Terraform reads the recorded key, not the alias on this command"; \
		echo "line, so the run would touch the other operator's state."; \
		echo "Re-run: make oci-infra-reinit OWNER_ALIAS=$(OWNER_ALIAS_RAW)"; \
		exit 1; \
	fi
endef

# The recorded endpoint, read the same way as the key above. migrate-state
# uses it to tell a checkout still bound to the old bucket from one that
# already points where this file says.
override RECORDED_ENDPOINT_CMD := tr ',{}' '\n\n\n' < .terraform/terraform.tfstate 2>/dev/null \
	| sed -n 's/^[[:space:]]*"s3"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1

# Pull the state the working copy is bound to into $(STATE_BACKUP_FILE). The
# stand-in for object versioning, which R2 does not offer: a refused read
# stops the target before anything is written, and an empty read (no state
# stored yet, the first apply) leaves no empty file behind to be mistaken for
# a backup. `terraform state pull` takes no lock, so it never blocks the
# operation it protects.
define state_backup
	@set -e; umask 077; mkdir -p "$(STATE_BACKUP_DIR)"; \
	out="$(STATE_BACKUP_FILE)"; \
	if [ -e "$$out" ]; then \
		echo "REFUSED: $$out already exists; not overwriting a backup."; \
		exit 1; \
	fi; \
	if ! terraform state pull > "$$out.partial"; then \
		rm -f "$$out.partial"; \
		echo "REFUSED: could not read the current state, so it is not backed up."; \
		echo "Nothing was changed."; \
		exit 1; \
	fi; \
	if [ -s "$$out.partial" ]; then \
		mv "$$out.partial" "$$out"; \
		echo "State backed up to infra/oci/$$out"; \
	else \
		rm -f "$$out.partial"; \
		echo "No state stored yet under $(OCI_STATE_KEY); nothing to back up."; \
	fi
endef

help: ## Show this help
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-24s\033[0m %s\n", $$1, $$2}'

# The env file holds the bucket's access key pair, so it should be readable by
# its owner alone. A prerequisite of every target that hands terraform or curl
# that pair -- anything that reads or writes state -- so a new one cannot be
# added without it by forgetting a line in its recipe; `help`, `validate`,
# `test` and `init-local` touch no state and skip it. Checked when a target
# runs rather than at parse time, so `help` and dry runs work on a loose file.
# migrate-state's sub-make reading the legacy file runs it for that file.
# `ls -lnL` because it is the one permission reader BSD and GNU agree on;
# columns 5-10 are the group and other bits. /dev/null and a missing file are
# not regular files and pass.
env-file-private:
	@f="$(OCI_BACKEND_ENV_FILE)"; \
	if [ -f "$$f" ]; then \
		bits=$$(ls -lnL "$$f" | cut -c5-10); \
		if [ "$$bits" != "------" ]; then \
			echo "REFUSED: $$f holds the state bucket's access key and is readable"; \
			echo "by group or others (mode $$(ls -lnL "$$f" | cut -c1-10))."; \
			echo "Run: chmod 600 infra/oci/$$f"; \
			exit 1; \
		fi; \
	fi

# `reinit` is `init` with -reconfigure: it rebinds .terraform/ to the bucket
# the env file names without copying state in either direction. That is what
# a second checkout needs after the migration, and what a rollback to the old
# bucket is. `override` for the reason TF_PLAN_REPLACE carries it: the flag
# lands unquoted in terraform's argv.
override TF_INIT_FLAGS :=
reinit: override TF_INIT_FLAGS := -reconfigure
reinit: init ## Re-point .terraform/ at the bucket in the env file, copying no state (-reconfigure)

init: env-file-private ## Initialize Terraform against the R2 state bucket
	@if [ -z "$(OCI_STATE_BUCKET)" ] || [ -z "$(OCI_STATE_ENDPOINT)" ]; then \
		echo "OCI_STATE_BUCKET and R2_ACCOUNT_ID are required."; \
		echo "Copy .oci-backend.env.example to $(OCI_BACKEND_ENV_FILE) and fill it in."; \
		echo ""; \
		echo "To skip remote state entirely (validation/testing only):"; \
		echo "  make test-infra"; \
		exit 1; \
	fi
	@if [ -z "$(OCI_STATE_KEY)" ]; then \
		echo "OWNER_ALIAS is required for oci-infra-init."; \
		echo "It selects the state object key, and init is the target that"; \
		echo "records that key in .terraform/ -- so an init without it would"; \
		echo "bind this working copy to a key nobody chose, which a later"; \
		echo "plan/apply cannot correct."; \
		echo "Example: make oci-infra-init OWNER_ALIAS=aaffinit"; \
		echo ""; \
		echo "To skip remote state entirely (validation/testing only):"; \
		echo "  make test-infra"; \
		exit 1; \
	fi
	terraform init $(TF_INIT_FLAGS) \
		-backend-config="bucket=$(OCI_STATE_BUCKET)" \
		-backend-config="key=$(OCI_STATE_KEY)" \
		-backend-config="region=$(OCI_STATE_REGION)" \
		-backend-config="endpoints={s3=\"$(OCI_STATE_ENDPOINT)\"}"
	@# A saved plan records the backend config it was made under, and
	@# `terraform apply tfplan` uses that record rather than the binding this
	@# init just wrote. So a successful init -- and with it reinit and
	@# migrate-state, which run it -- discards any tfplan; a failed one stops
	@# make above and leaves it alone.
	@if [ -e tfplan ]; then \
		rm -f tfplan; \
		echo "Removed tfplan: a saved plan keeps the backend it was made with. Plan again."; \
	fi

init-local: ## Initialize Terraform without a remote backend (validation/testing only)
	terraform init -backend=false

validate: ## Validate the OCI Terraform configuration
	terraform validate

test: ## Run Terraform native tests (requires TF >= 1.10, no credentials needed)
	@TF_VER=$$(terraform version -json 2>/dev/null | sed -n 's/.*"terraform_version":[[:space:]]*"\([^"]*\)".*/\1/p'); \
	MAJOR=$$(echo "$$TF_VER" | cut -d. -f1); \
	MINOR=$$(echo "$$TF_VER" | cut -d. -f2); \
	if [ -z "$$TF_VER" ]; then \
		echo "Unable to detect terraform version from 'terraform version -json'."; \
		exit 1; \
	fi; \
	if [ "$$MAJOR" -lt 1 ] || { [ "$$MAJOR" -eq 1 ] && [ "$$MINOR" -lt 10 ]; }; then \
		echo "This root needs Terraform >= 1.10.0 (found $$TF_VER)."; \
		echo "versions.tf says the same: mock_provider needs 1.7, the"; \
		echo "cross-variable validation guarding ssh_allowed_cidrs needs 1.9,"; \
		echo "and backend.tf's use_lockfile needs 1.10."; \
		exit 1; \
	fi
	terraform test

plan: env-file-private ## Generate and show an execution plan
	@if [ -z "$(OWNER_ALIAS_RAW)" ]; then \
		echo "OWNER_ALIAS is required for oci-infra-plan."; \
		echo "Without it TF_VAR_FLAGS is empty and terraform prompts for"; \
		echo "owner_alias, so tfplan is written for whatever is typed at the"; \
		echo "prompt -- which need not be the alias whose state key init"; \
		echo "recorded. oci-infra-apply then applies that plan against this"; \
		echo "backend regardless."; \
		echo "Example: make oci-infra-plan OWNER_ALIAS=aaffinit"; \
		exit 1; \
	fi
	$(assert_state_key_matches)
	terraform plan $(TF_VAR_FLAGS) $(TF_PLAN_REPLACE) -out=tfplan

# The instance ignores metadata changes (compute.tf), so a cloud-init template
# edit reaches the box only through a deliberate rebuild. This is that rebuild:
# `plan` with one -replace, so it inherits the alias guard, the state-key check
# and the backend credentials and checksum setting exported above, and `apply`
# applies the saved plan as usual. `override` on both sides keeps
# TF_PLAN_REPLACE out of reach of the command line, where it would land
# unquoted in terraform's argv.
override TF_PLAN_REPLACE :=
rebuild: override TF_PLAN_REPLACE := -replace=oci_core_instance.k3s
rebuild: plan ## Plan a rebuild of the instance (cluster is wiped); then oci-infra-apply

# Named together, `plan` would be made once, for whichever goal make
# reached first, and the rebuild could silently come out as a plain plan.
ifneq ($(filter plan,$(MAKECMDGOALS)),)
ifneq ($(filter rebuild,$(MAKECMDGOALS)),)
$(error plan and rebuild each write tfplan; run one of them)
endif
endif

apply: env-file-private ## Apply the saved plan (run oci-infra-plan first)
	@if [ -z "$(OWNER_ALIAS_RAW)" ]; then \
		echo "OWNER_ALIAS is required for oci-infra-apply."; \
		echo "Example: make oci-infra-apply OWNER_ALIAS=aaffinit CONFIRM_APPLY=aaffinit"; \
		exit 1; \
	fi
	$(assert_state_key_matches)
	@if [ ! -f tfplan ]; then \
		echo "tfplan not found. Run 'make oci-infra-plan OWNER_ALIAS=$(OWNER_ALIAS_RAW)' first."; \
		exit 1; \
	fi
	@if [ "$${CONFIRM_APPLY_RAW:-}" != "$(OWNER_ALIAS_RAW)" ]; then \
		echo "REFUSED: missing manual confirmation for apply."; \
		echo "Re-run with CONFIRM_APPLY=$(OWNER_ALIAS_RAW)"; \
		exit 1; \
	fi
	$(state_backup)
	terraform apply tfplan
	@echo ""
	@terraform output -raw post_apply_checklist 2>/dev/null || true

destroy: env-file-private ## Destroy the free-tier box and its network
	@if [ -z "$(OWNER_ALIAS_RAW)" ]; then \
		echo "OWNER_ALIAS is required for oci-infra-destroy."; \
		echo "Example: make oci-infra-destroy OWNER_ALIAS=aaffinit CONFIRM_DESTROY=aaffinit-free"; \
		exit 1; \
	fi
	$(assert_state_key_matches)
	@# TF_CLI_ARGS and TF_CLI_ARGS_destroy are appended by Terraform itself, so
	@# they reach `terraform destroy` without passing through TF_VAR_FLAGS. A
	@# guard that reads only TF_VAR_FLAGS therefore inspects the one channel
	@# nobody would use to sneak the flag in.
	@# The patterns deliberately stop at the flag name rather than requiring a
	@# trailing space: terraform also accepts the assignment form, and
	@# -auto-approve=true slipped straight through the space-delimited version
	@# of this guard.
	@case " $(TF_VAR_FLAGS) $${TF_CLI_ARGS:-} $${TF_CLI_ARGS_destroy:-} " in *" -auto-approve"*|*" --auto-approve"*) \
		echo "REFUSED: -auto-approve is not allowed for destructive operations."; \
		exit 1; \
	esac
	@if [ "$${CONFIRM_DESTROY_RAW:-}" != "$(OWNER_ALIAS_RAW)-free" ]; then \
		echo "REFUSED: missing manual confirmation for destroy."; \
		echo "Re-run with CONFIRM_DESTROY=$(OWNER_ALIAS_RAW)-free"; \
		exit 1; \
	fi
	@echo "NOTE: the reserved public IP is destroyed too. Point the DNS A record at"
	@echo "the new one after any rebuild (direct edge: then make oci-dns-check)."
	$(state_backup)
	terraform destroy $(TF_VAR_FLAGS)

state-backup: env-file-private ## Copy the current state to .state-backups/ (apply and destroy already do)
	@if [ -z "$(OWNER_ALIAS_RAW)" ]; then \
		echo "OWNER_ALIAS is required for oci-infra-state-backup."; \
		exit 1; \
	fi
	$(assert_state_key_matches)
	$(state_backup)

# One-time move from the OCI Object Storage bucket to R2.
#
# Not `terraform init -migrate-state`. That runs both backends in one process
# with one environment, so both read the same AWS_ACCESS_KEY_ID, and the old
# bucket and the new one have different keys: measured on Terraform 1.16.3
# against two S3 stubs, the migration stops at `InvalidAccessKeyId` listing the
# old bucket with the new key. The ways round it put a secret where this file
# never puts one -- `-backend-config=secret_key=...` is in argv *and* written
# in plain text into .terraform/terraform.tfstate (measured), and a profile
# needs a second credentials file.
#
# So the copy is made in steps, each with its own key pair: a sub-make reads
# the old state with the legacy file's keys, `reinit` binds .terraform/ to R2
# with this file's, and `terraform state push` writes the backup there. Push
# keeps terraform's own guards -- it refuses a different lineage or a lower
# serial, and -force is never passed -- so a bucket that already holds other
# state is never overwritten. The old bucket is only ever read.
#
# Into an empty key, terraform writes the state under a *new* lineage with
# serial 1 -- measured on 1.16.3 for `state push`, `state push -force` and
# `init -migrate-state` alike -- so the read-back is compared with the backup
# on everything except lineage, serial and terraform_version.
#
# The plan at the end is the verification: a state that lost a resource plans
# a create for it. It compares against the live tenancy, so drift that
# predates the migration shows up too; run oci-infra-plan before migrating to
# know the baseline is clean.
migrate-state: env-file-private ## One-time: copy this alias's state from the old OCI bucket to R2, then plan (expects no changes)
	@if [ -z "$(OWNER_ALIAS_RAW)" ]; then \
		echo "OWNER_ALIAS is required for oci-infra-migrate-state."; \
		exit 1; \
	fi
	$(assert_state_key_matches)
	@if [ -z "$(OCI_STATE_BUCKET)" ] || [ -z "$(OCI_STATE_ENDPOINT)" ] || [ -n "$(OCI_STATE_NAMESPACE)" ]; then \
		echo "$(OCI_BACKEND_ENV_FILE) must describe the R2 bucket (OCI_STATE_BUCKET,"; \
		echo "R2_ACCOUNT_ID and the R2 token's key pair) before migrating to it."; \
		exit 1; \
	fi
	@if [ ! -f "$(OCI_LEGACY_BACKEND_ENV_FILE)" ]; then \
		echo "$(OCI_LEGACY_BACKEND_ENV_FILE) not found. It holds the old OCI Object Storage"; \
		echo "settings (OCI_STATE_BUCKET, OCI_STATE_NAMESPACE, the Customer Secret Key pair);"; \
		echo "migrate-state reads the old state with them."; \
		exit 1; \
	fi
	@recorded=$$($(RECORDED_ENDPOINT_CMD)); \
	if [ -z "$$recorded" ]; then \
		echo "REFUSED: .terraform/ is not bound to a remote bucket, so there is no old state"; \
		echo "to read. Bind it to the old bucket first:"; \
		echo "  make oci-infra-reinit OWNER_ALIAS=$(OWNER_ALIAS_RAW) OCI_BACKEND_ENV_FILE=$(OCI_LEGACY_BACKEND_ENV_FILE)"; \
		exit 1; \
	fi; \
	if [ "$$recorded" = "$(OCI_STATE_ENDPOINT)" ]; then \
		echo "Nothing to migrate: .terraform/ already points at $$recorded."; \
		exit 1; \
	fi
	@# The line below starts sub-makes, and make runs such a line even under -n,
	@# so without the guard a dry run would push state. Under -n MAKEFLAGS
	@# leads with the single-letter flags, n among them.
	@if [ -n "$(findstring n,$(firstword -$(MAKEFLAGS)))" ]; then \
		echo "make -n: migrate-state runs nothing in a dry run."; \
		exit 0; \
	fi; \
	set -e; \
	backup="$(STATE_BACKUP_FILE)"; \
	readback="$(patsubst %.tfstate,%-readback.tfstate,$(STATE_BACKUP_FILE))"; \
	rollback() { \
		echo ""; \
		echo "The old bucket was only read. To point this checkout back at it:"; \
		echo "  make oci-infra-reinit OWNER_ALIAS=$(OWNER_ALIAS_RAW) OCI_BACKEND_ENV_FILE=$(OCI_LEGACY_BACKEND_ENV_FILE)"; \
	}; \
	body() { sed -e '/^  "lineage": /d' -e '/^  "serial": /d' -e '/^  "terraform_version": /d' "$$1"; }; \
	echo "1/5 Backing up the state from the old bucket"; \
	$(MAKE) --no-print-directory state-backup OWNER_ALIAS=$(OWNER_ALIAS_RAW) \
		OCI_BACKEND_ENV_FILE=$(OCI_LEGACY_BACKEND_ENV_FILE) STATE_BACKUP_STAMP=$(STATE_BACKUP_STAMP); \
	if [ ! -s "$$backup" ]; then \
		echo "REFUSED: the old bucket holds no state under $(OCI_STATE_KEY); nothing to migrate."; \
		exit 1; \
	fi; \
	echo "2/5 Binding .terraform/ to $(OCI_STATE_ENDPOINT)"; \
	if ! $(MAKE) --no-print-directory reinit OWNER_ALIAS=$(OWNER_ALIAS_RAW); then rollback; exit 1; fi; \
	echo "3/5 Writing $$backup to the new bucket"; \
	if ! terraform state push "$$backup"; then \
		echo "terraform refused the push. It never overwrites a state with another"; \
		echo "lineage or a higher serial, so the new bucket was left as it was."; \
		rollback; exit 1; \
	fi; \
	echo "4/5 Reading it back"; \
	if ! (umask 077; terraform state pull > "$$readback"); then rollback; exit 1; fi; \
	if [ "$$(body "$$backup")" != "$$(body "$$readback")" ]; then \
		echo "REFUSED: the state read back from the new bucket differs from the backup:"; \
		echo "  diff $$backup $$readback"; \
		rollback; exit 1; \
	fi; \
	echo "5/5 Planning against the migrated state; expecting no changes"; \
	rc=0; terraform plan $(TF_VAR_FLAGS) -input=false -detailed-exitcode || rc=$$?; \
	case "$$rc" in \
		0) ;; \
		2) echo "REFUSED: the plan against the migrated state is not empty."; \
		   echo "If oci-infra-plan showed the same changes before migrating, the state is"; \
		   echo "fine and the drift is older; otherwise do not apply."; \
		   rollback; exit 1 ;; \
		*) echo "REFUSED: the plan failed."; rollback; exit 1 ;; \
	esac; \
	echo ""; \
	echo "Migrated. The state for $(OCI_STATE_KEY) is now in $(OCI_STATE_BUCKET) at"; \
	echo "$(OCI_STATE_ENDPOINT), and the plan against it is empty."; \
	echo "Backup of the old state: infra/oci/$$backup"; \
	echo "Keep $(OCI_LEGACY_BACKEND_ENV_FILE) and the old bucket until you are sure;"; \
	echo "infra/oci/README.md says how to retire both."

# What use_lockfile relies on, asked of the real bucket: a create with
# `If-None-Match: *` must succeed once and then fail with 412 while the object
# exists. The probe runs the lock's own lifecycle -- conditional PUT, GET,
# DELETE -- on a throwaway key, so it also shows the token may read and delete,
# which releasing a lock needs.
#
# curl signs the requests itself (--aws-sigv4). The key pair reaches it on
# stdin as a curl config line written by the shell's printf builtin, so it is
# never in an argv that `ps` can read; a quote or backslash in it would be
# misread by that config syntax, so such a pair is refused rather than escaped.
lock-probe: env-file-private ## Check the state bucket honours If-None-Match, which state locking relies on
	@if [ -z "$(OCI_STATE_BUCKET)" ] || [ -z "$(OCI_STATE_ENDPOINT)" ]; then \
		echo "OCI_STATE_BUCKET and R2_ACCOUNT_ID are required."; \
		exit 1; \
	fi
	@set -e; \
	if [ -z "$${AWS_ACCESS_KEY_ID:-}" ] || [ -z "$${AWS_SECRET_ACCESS_KEY:-}" ]; then \
		echo "AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are required ($(OCI_BACKEND_ENV_FILE))."; \
		exit 1; \
	fi; \
	case "$$AWS_ACCESS_KEY_ID$$AWS_SECRET_ACCESS_KEY" in \
		*'"'*|*'\'*) echo "REFUSED: the key pair contains a quote or a backslash."; exit 1 ;; \
	esac; \
	url="$(patsubst %/,%,$(OCI_STATE_ENDPOINT))/$(OCI_STATE_BUCKET)/tflock-probe-$$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"; \
	probe() { \
		printf 'user = "%s:%s"\n' "$$AWS_ACCESS_KEY_ID" "$$AWS_SECRET_ACCESS_KEY" | \
			curl -sS -K - --aws-sigv4 "aws:amz:$(OCI_STATE_REGION):s3" \
				-o /dev/null -w '%{http_code}' "$$@" "$$url" || true; \
	}; \
	create=$$(probe -X PUT -H 'If-None-Match: *' --data-binary ''); \
	fetched=$$(probe -X GET); \
	again=$$(probe -X PUT -H 'If-None-Match: *' --data-binary ''); \
	delete=$$(probe -X DELETE); \
	echo "conditional create:        $$create (want 200)"; \
	echo "read:                      $$fetched (want 200)"; \
	echo "second conditional create: $$again (want 412)"; \
	echo "delete:                    $$delete (want 204)"; \
	if [ "$$create" = 200 ] && [ "$$fetched" = 200 ] && [ "$$again" = 412 ] && [ "$$delete" = 204 ]; then \
		echo "The bucket honours If-None-Match: use_lockfile locks are exclusive."; \
	else \
		echo "FAILED: use_lockfile cannot be trusted on this bucket; see infra/oci/README.md."; \
		exit 1; \
	fi

kubeconfig: env-file-private ## Fetch a kubeconfig that reaches the API through an SSH tunnel
	@set -e; \
	IP=$$(terraform output -raw public_ip); \
	USER=$$(terraform output -raw ssh_command | awk '{print $$2}' | cut -d@ -f1); \
	DEST="$$HOME/.kube/sre-simulator-free"; \
	mkdir -p "$$HOME/.kube"; \
	scp -o StrictHostKeyChecking=accept-new "$$USER@$$IP:/home/$$USER/.kube/config" "$$DEST"; \
	sed -i.bak 's#server: https://.*#server: https://127.0.0.1:6443#' "$$DEST"; \
	rm -f "$$DEST.bak"; \
	kubectl --kubeconfig "$$DEST" config rename-context \
		"$$(kubectl --kubeconfig "$$DEST" config current-context)" sre-simulator-oci >/dev/null; \
	chmod 600 "$$DEST"; \
	echo "Kubeconfig written to $$DEST"; \
	echo ""; \
	echo "Port 6443 is closed at the NSG by design. Open the tunnel first:"; \
	echo "  ssh -N -L 6443:127.0.0.1:6443 $$USER@$$IP"; \
	echo "then:"; \
	echo "  export KUBECONFIG=$$DEST"

ssh: env-file-private ## SSH into the box
	@IP=$$(terraform output -raw public_ip); \
	USER=$$(terraform output -raw ssh_command | awk '{print $$2}' | cut -d@ -f1); \
	exec ssh "$$USER@$$IP"

output: env-file-private ## Show all Terraform outputs
	terraform output

output-public-ip: env-file-private ## Print only the reserved public IP (read by make oci-dns-check)
	@terraform output -raw public_ip
