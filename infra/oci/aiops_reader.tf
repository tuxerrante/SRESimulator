# ---------------------------------------------------------------------------
# AIOps read-only identity: one user in one group of an identity domain, with
# an API signing key whose *public* half the owner generates locally, and one
# policy that lets the group look but not touch. Off by default; README.md,
# "AIOps read-only identity", has the owner steps and the reasoning behind
# each statement.
#
# Kept in one file -- variables, resources and outputs -- so the feature can be
# read, reviewed and removed as a unit.
#
# Identity model. The user, group and key are oci_identity_domains_*
# resources, because only the identity-domain user carries the full set of
# credential capabilities: the legacy oci_identity_user_capabilities_management
# cannot switch off database passwords or OAuth2 client credentials, both on
# by default for a domain user. This needs a tenancy with identity domains,
# which every tenancy created in recent years has; a legacy IAM tenancy is not
# supported. The domain is the tenancy's Default domain, found by name, unless
# aiops_reader_idcs_endpoint names another one.
# ---------------------------------------------------------------------------

variable "aiops_reader_enabled" {
  description = "Create the read-only AIOps user, group, API key and policy. Off by default."
  type        = bool
  default     = false
}

variable "tenancy_ocid" {
  description = "Tenancy OCID. The identity domain is looked up and the tenancy-scoped policy lives in the root compartment. Needed only with aiops_reader_enabled, and only when compartment_ocid is not itself the tenancy."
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
    error_message = "aiops_reader_enabled needs tenancy_ocid: the identity domain and a policy with an `in tenancy` statement belong to the root compartment."
  }
}

variable "aiops_reader_idcs_endpoint" {
  description = "URL of the identity domain to create the reader in. Null looks up the tenancy's Default domain."
  type        = string
  default     = null

  validation {
    condition     = var.aiops_reader_idcs_endpoint == null || can(regex("^https://idcs-[0-9a-f]+\\.identity\\.oraclecloud\\.com(:443)?/?$", var.aiops_reader_idcs_endpoint))
    error_message = "aiops_reader_idcs_endpoint must be an identity domain URL, https://idcs-<hex>.identity.oraclecloud.com (oci iam domain list, the url field)."
  }
}

variable "aiops_reader_email" {
  description = "Primary email of the AIOps reader user. Identity domains refuse a user without one."
  type        = string
  default     = null

  validation {
    condition = (
      !var.aiops_reader_enabled ||
      can(regex("^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$", var.aiops_reader_email))
    )
    error_message = "aiops_reader_enabled needs aiops_reader_email, a valid address: identity domains require a primary email on every user."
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

  aiops_reader_lookup_domain = var.aiops_reader_enabled && var.aiops_reader_idcs_endpoint == null

  aiops_reader_idcs_endpoint = (
    var.aiops_reader_idcs_endpoint != null
    ? var.aiops_reader_idcs_endpoint
    : try(data.oci_identity_domains.aiops_reader_default[0].domains[0].url, null)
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
  # back. Every type is from the OCI Core Services policy reference
  # (corepolicyreference_topic-ResourceTypes.htm and
  # corepolicyreference_topic-Details_for_Verb__ResourceType_Combinations.htm):
  #   inspect all-resources  -- list, no confidential data or user metadata
  #     (Verbs.htm). It does reach object *names*: `inspect objects` covers
  #     ListObjects and HeadObject, but not GetObject, which needs OBJECT_READ.
  #   read instances, not instance-family -- inspect alone covers no instance
  #     API at all, and INSTANCE_READ (ListInstances, GetInstance) returns the
  #     instance metadata, user_data included; no permission separates the two.
  #     The family would add console-histories and instance-images, which
  #     together with instances make ShowConsoleHistoryData -- the serial
  #     console log -- readable. cloud-init.yaml.tftpl must therefore stay
  #     free of secrets.
  #   networking type by type, not virtual-network-family -- the family
  #     includes ipsec-connections, whose read grants
  #     IPSEC_CONNECTION_DEVICE_CONFIG_READ and with it
  #     GetIPSecConnectionTunnelSharedSecret, the VPN pre-shared key. The list
  #     below is what the box uses: no cpes, drg-*, ipsec-connections,
  #     cross-connects, virtual-circuits or peering.
  #   read log-groups beside log-content -- log search needs both
  #     (Logging/Concepts/searchinglogs.htm).
  # Nothing names secret-family, vaults, keys, buckets or objects beyond the
  # inspect; tests/aiops_reader.tftest.hcl and scripts/oci-aiops-reader.test.sh
  # keep it that way.
  aiops_reader_subject = "group id ${try(oci_identity_domains_group.aiops_reader[0].ocid, "")}"
  aiops_reader_grants = [
    "inspect all-resources in tenancy",
    "read instances in ${local.aiops_reader_scope}",
    "read vcns in ${local.aiops_reader_scope}",
    "read subnets in ${local.aiops_reader_scope}",
    "read security-lists in ${local.aiops_reader_scope}",
    "read route-tables in ${local.aiops_reader_scope}",
    "read network-security-groups in ${local.aiops_reader_scope}",
    "read internet-gateways in ${local.aiops_reader_scope}",
    "read nat-gateways in ${local.aiops_reader_scope}",
    "read public-ips in ${local.aiops_reader_scope}",
    "read vnics in ${local.aiops_reader_scope}",
    "read metrics in ${local.aiops_reader_scope}",
    "read log-groups in ${local.aiops_reader_scope}",
    "read log-content in ${local.aiops_reader_scope}",
    "read audit-events in ${local.aiops_reader_scope}",
  ]
  aiops_reader_statements = [
    for grant in local.aiops_reader_grants : "Allow ${local.aiops_reader_subject} to ${grant}"
  ]
}

data "oci_identity_domains" "aiops_reader_default" {
  count = local.aiops_reader_lookup_domain ? 1 : 0

  compartment_id = local.aiops_reader_tenancy_ocid
  display_name   = "Default"

  lifecycle {
    postcondition {
      condition     = length(self.domains) == 1
      error_message = "No Default identity domain found in the tenancy. The AIOps reader needs identity domains (a legacy IAM tenancy cannot switch off a user's DB and OAuth2 credentials); set aiops_reader_idcs_endpoint to use another domain."
    }
  }
}

# API keys only. Every other credential a domain user may create for itself
# -- console password, auth token, Customer Secret Key, SMTP, database
# password, OAuth2 client credential -- is switched off, so a leaked key
# cannot be traded for another credential.
resource "oci_identity_domains_user" "aiops_reader" {
  count = local.aiops_reader_count

  idcs_endpoint = local.aiops_reader_idcs_endpoint
  schemas       = ["urn:ietf:params:scim:schemas:core:2.0:User"]
  user_name     = "${local.prefix}-aiops-reader"
  description   = "Read-only AIOps identity for the SRE Simulator free-tier box (infra/oci). API key only."

  name {
    family_name = "${local.prefix}-aiops-reader"
  }

  emails {
    type    = "work"
    value   = var.aiops_reader_email
    primary = true
  }

  urnietfparamsscimschemasoracleidcsextensioncapabilities_user {
    can_use_api_keys                 = true
    can_use_auth_tokens              = false
    can_use_console_password         = false
    can_use_customer_secret_keys     = false
    can_use_db_credentials           = false
    can_use_oauth2client_credentials = false
    can_use_smtp_credentials         = false
  }

  lifecycle {
    # The service adds the extension schemas it returns (capabilities among
    # them); listing them here or not makes no difference to the request.
    ignore_changes = [schemas]
  }
}

resource "oci_identity_domains_group" "aiops_reader" {
  count = local.aiops_reader_count

  idcs_endpoint = local.aiops_reader_idcs_endpoint
  schemas       = ["urn:ietf:params:scim:schemas:core:2.0:Group"]
  display_name  = "${local.prefix}-aiops-readers"

  members {
    type  = "User"
    value = oci_identity_domains_user.aiops_reader[0].id
    ocid  = oci_identity_domains_user.aiops_reader[0].ocid
  }

  lifecycle {
    ignore_changes = [schemas]
  }
}

# key is the public half. State records it and the fingerprint OCI computes
# from it, neither of which is a secret.
resource "oci_identity_domains_api_key" "aiops_reader" {
  count = local.aiops_reader_count

  idcs_endpoint = local.aiops_reader_idcs_endpoint
  schemas       = ["urn:ietf:params:scim:schemas:oracle:idcs:apikey"]
  key           = trimspace(var.aiops_reader_api_public_key)
  description   = "AIOps reader signing key (infra/oci)."

  user {
    value = oci_identity_domains_user.aiops_reader[0].id
    ocid  = oci_identity_domains_user.aiops_reader[0].ocid
  }
}

# Attached to the tenancy because one statement is tenancy-wide; a policy
# attached to a compartment cannot grant `in tenancy`.
resource "oci_identity_policy" "aiops_reader" {
  count = local.aiops_reader_count

  compartment_id = local.aiops_reader_tenancy_ocid
  name           = "${local.prefix}-aiops-reader"
  description    = "Read-only AIOps access for ${local.prefix}-aiops-readers: inspect everything, read the box's compute, network, metrics, logs and audit events. No secrets, keys, VPN secrets or object contents."
  statements     = local.aiops_reader_statements
  freeform_tags  = local.tags
}

output "aiops_reader_user_ocid" {
  description = "OCID of the AIOps reader user: the `user=` line of its OCI CLI profile. Null when aiops_reader_enabled is false."
  value       = try(oci_identity_domains_user.aiops_reader[0].ocid, null)
}

output "aiops_reader_fingerprint" {
  description = "Fingerprint of the reader's API key: the `fingerprint=` line of its OCI CLI profile. Null when aiops_reader_enabled is false."
  value       = try(oci_identity_domains_api_key.aiops_reader[0].fingerprint, null)
}

output "aiops_reader_compartment_ocid" {
  description = "Compartment the reader can read in; `make oci-aiops-reader-check` takes it as OCI_AIOPS_COMPARTMENT_OCID. Null when aiops_reader_enabled is false."
  value       = var.aiops_reader_enabled ? var.compartment_ocid : null
}

output "aiops_reader_policy_statements" {
  description = "The statements of the reader policy, for review. Empty when aiops_reader_enabled is false."
  value       = var.aiops_reader_enabled ? local.aiops_reader_statements : []
}
