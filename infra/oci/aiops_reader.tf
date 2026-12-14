# ---------------------------------------------------------------------------
# AIOps read-only identity: one IAM user in one group, with an API signing key
# whose *public* half the owner generates locally, and one policy that lets the
# group look but not touch. Off by default; README.md, "AIOps read-only
# identity", has the owner steps and the reasoning behind each statement.
#
# Kept in one file -- variables, resources and outputs -- so the feature can be
# read, reviewed and removed as a unit.
#
# Identity model. The oci_identity_* resources call the IAM API (20160918).
# In a tenancy with identity domains those calls act on the Default domain
# (https://docs.oracle.com/en-us/iaas/Content/Identity/conversion/introduction.htm),
# and in a legacy tenancy on the only user store there is, so the same
# resources serve both. A user in any *other* identity domain would need the
# oci_identity_domains_* resources instead; this root does not create one.
# Identity-domain tenancies require an email on every user, which is why
# aiops_reader_email is mandatory here even though the provider marks it
# optional.
# ---------------------------------------------------------------------------

variable "aiops_reader_enabled" {
  description = "Create the read-only AIOps IAM user, group, API key and policy. Off by default."
  type        = bool
  default     = false
}

variable "tenancy_ocid" {
  description = "Tenancy OCID. IAM users, groups and the tenancy-scoped policy live in the root compartment. Needed only with aiops_reader_enabled, and only when compartment_ocid is not itself the tenancy."
  type        = string
  default     = null

  validation {
    condition     = var.tenancy_ocid == null || can(regex("^ocid1\\.tenancy\\.", var.tenancy_ocid))
    error_message = "tenancy_ocid must be an OCID starting with ocid1.tenancy. (the tenancy line of ~/.oci/config)."
  }

  validation {
    condition = (
      !var.aiops_reader_enabled ||
      var.tenancy_ocid != null ||
      can(regex("^ocid1\\.tenancy\\.", var.compartment_ocid))
    )
    error_message = "aiops_reader_enabled needs tenancy_ocid: IAM users, groups and a policy with an `in tenancy` statement can only live in the root compartment."
  }
}

variable "aiops_reader_email" {
  description = "Email recorded on the AIOps reader user. Identity-domain tenancies refuse a user without one."
  type        = string
  default     = null

  validation {
    condition = (
      !var.aiops_reader_enabled ||
      can(regex("^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$", var.aiops_reader_email))
    )
    error_message = "aiops_reader_enabled needs aiops_reader_email, a valid address: tenancies with identity domains require an email on every user."
  }
}

variable "aiops_reader_api_public_key" {
  description = "PEM public key (-----BEGIN PUBLIC KEY-----) for the reader's API signing key. Generate the pair locally; only the public half belongs here."
  type        = string
  default     = null

  # The public half only. A private key pasted here would be written to plan
  # files and to state in the clear, which is exactly what the README's
  # key-generation step exists to avoid, so any PRIVATE KEY marker is refused
  # outright, whatever else the value contains.
  validation {
    condition     = !can(regex("PRIVATE KEY", upper(var.aiops_reader_api_public_key)))
    error_message = "aiops_reader_api_public_key contains a PRIVATE KEY block. Pass the public half only (openssl rsa -pubout); never put a private key in a tfvars file or in state."
  }

  validation {
    condition = (
      !var.aiops_reader_enabled ||
      can(regex("^-----BEGIN PUBLIC KEY-----\\r?\\n[A-Za-z0-9+/=\\r\\n]+-----END PUBLIC KEY-----$", trimspace(var.aiops_reader_api_public_key)))
    )
    error_message = "aiops_reader_enabled needs aiops_reader_api_public_key: a PEM public key from `openssl rsa -pubout`, from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----."
  }
}

locals {
  aiops_reader_count = var.aiops_reader_enabled ? 1 : 0

  aiops_reader_tenancy_ocid = (
    var.tenancy_ocid != null ? var.tenancy_ocid : var.compartment_ocid
  )

  # The box's compartment, in policy syntax. compartment_ocid may be the
  # tenancy itself (variables.tf allows it), and `compartment id <tenancy>` is
  # not a valid location, so that case falls back to `tenancy`.
  aiops_reader_scope = (
    can(regex("^ocid1\\.tenancy\\.", var.compartment_ocid))
    ? "tenancy"
    : "compartment id ${var.compartment_ocid}"
  )

  # One verb and one resource type per line, so a test can read each grant
  # back. Every type is from the OCI policy reference:
  #   inspect all-resources  -- list, no confidential data or user metadata
  #     (Verbs.htm). It does reach object *names*: `inspect objects` covers
  #     ListObjects and HeadObject (objectstoragepolicyreference.htm), but not
  #     GetObject, which needs OBJECT_READ.
  #   read instances, not instance-family -- inspect alone covers no instance
  #     API at all, and INSTANCE_READ (ListInstances, GetInstance) returns the
  #     instance metadata, user_data included; no permission separates the two
  #     (corepolicyreference, "instances"). The family would add
  #     console-histories and instance-images, which together with
  #     instances make ShowConsoleHistoryData -- the serial console log --
  #     readable. cloud-init.yaml.tftpl must therefore stay free of secrets.
  #   read log-groups beside log-content -- log search needs both
  #     (Logging/Concepts/searchinglogs.htm).
  # Nothing names secret-family, vaults, keys, buckets or objects beyond
  # that inspect; tests/aiops_reader.tftest.hcl keeps it that way.
  aiops_reader_subject = "group id ${try(oci_identity_group.aiops_reader[0].id, "")}"
  aiops_reader_grants = [
    "inspect all-resources in tenancy",
    "read instances in ${local.aiops_reader_scope}",
    "read virtual-network-family in ${local.aiops_reader_scope}",
    "read metrics in ${local.aiops_reader_scope}",
    "read log-groups in ${local.aiops_reader_scope}",
    "read log-content in ${local.aiops_reader_scope}",
    "read audit-events in ${local.aiops_reader_scope}",
  ]
  aiops_reader_statements = [
    for grant in local.aiops_reader_grants : "Allow ${local.aiops_reader_subject} to ${grant}"
  ]
}

resource "oci_identity_group" "aiops_reader" {
  count = local.aiops_reader_count

  compartment_id = local.aiops_reader_tenancy_ocid
  name           = "${local.prefix}-aiops-readers"
  description    = "Read-only AIOps access to the SRE Simulator free-tier box (infra/oci)."
  freeform_tags  = local.tags
}

resource "oci_identity_user" "aiops_reader" {
  count = local.aiops_reader_count

  compartment_id = local.aiops_reader_tenancy_ocid
  name           = "${local.prefix}-aiops-reader"
  description    = "Read-only AIOps identity for the SRE Simulator free-tier box (infra/oci). API key only."
  email          = var.aiops_reader_email
  freeform_tags  = local.tags
}

# An API signing key is the only credential this user needs. Switching the
# others off means a leaked key cannot be traded for a console password, an
# auth token or an S3-compatible Customer Secret Key, each of which users can
# otherwise create for themselves.
resource "oci_identity_user_capabilities_management" "aiops_reader" {
  count = local.aiops_reader_count

  user_id                      = oci_identity_user.aiops_reader[0].id
  can_use_api_keys             = true
  can_use_auth_tokens          = false
  can_use_console_password     = false
  can_use_customer_secret_keys = false
  can_use_smtp_credentials     = false
}

resource "oci_identity_user_group_membership" "aiops_reader" {
  count = local.aiops_reader_count

  group_id = oci_identity_group.aiops_reader[0].id
  user_id  = oci_identity_user.aiops_reader[0].id
}

# key_value is the public half. State records it and the fingerprint OCI
# computes from it, neither of which is a secret.
resource "oci_identity_api_key" "aiops_reader" {
  count = local.aiops_reader_count

  user_id   = oci_identity_user.aiops_reader[0].id
  key_value = trimspace(var.aiops_reader_api_public_key)
}

# Attached to the tenancy because one statement is tenancy-scoped; a policy
# attached to a compartment cannot grant `in tenancy`.
resource "oci_identity_policy" "aiops_reader" {
  count = local.aiops_reader_count

  compartment_id = local.aiops_reader_tenancy_ocid
  name           = "${local.prefix}-aiops-reader"
  description    = "Read-only AIOps access for ${local.prefix}-aiops-readers: inspect everything, read the box's compute, network, metrics, logs and audit events. No secrets, keys or object contents."
  statements     = local.aiops_reader_statements
  freeform_tags  = local.tags
}

output "aiops_reader_user_ocid" {
  description = "OCID of the AIOps reader user: the `user=` line of its OCI CLI profile. Null when aiops_reader_enabled is false."
  value       = try(oci_identity_user.aiops_reader[0].id, null)
}

output "aiops_reader_fingerprint" {
  description = "Fingerprint of the reader's API key: the `fingerprint=` line of its OCI CLI profile. Null when aiops_reader_enabled is false."
  value       = try(oci_identity_api_key.aiops_reader[0].fingerprint, null)
}

output "aiops_reader_compartment_ocid" {
  description = "Compartment the reader can read in; `make oci-aiops-reader-check` takes it as OCI_AIOPS_COMPARTMENT_OCID. Null when aiops_reader_enabled is false."
  value       = var.aiops_reader_enabled ? var.compartment_ocid : null
}

output "aiops_reader_policy_statements" {
  description = "The statements of the reader policy, for review. Empty when aiops_reader_enabled is false."
  value       = var.aiops_reader_enabled ? local.aiops_reader_statements : []
}
