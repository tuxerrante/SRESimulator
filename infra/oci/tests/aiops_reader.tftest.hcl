mock_provider "oci" {
  mock_data "oci_identity_availability_domains" {
    defaults = {
      availability_domains = [
        { name = "AAAA:EU-FRANKFURT-1-AD-1" },
        { name = "AAAA:EU-FRANKFURT-1-AD-2" },
        { name = "AAAA:EU-FRANKFURT-1-AD-3" },
      ]
    }
  }

  mock_data "oci_core_images" {
    defaults = {
      images = [
        { id = "ocid1.image.oc1.eu-frankfurt-1.aaaaaaaaubuntu2404arm" },
      ]
    }
  }

  mock_data "oci_core_vnic_attachments" {
    defaults = {
      vnic_attachments = [
        { vnic_id = "ocid1.vnic.oc1.eu-frankfurt-1.aaaaaaaavnic" },
      ]
    }
  }

  mock_data "oci_core_private_ips" {
    defaults = {
      private_ips = [
        { id = "ocid1.privateip.oc1.eu-frankfurt-1.aaaaaaaaprivateip" },
      ]
    }
  }

  mock_data "oci_identity_domains" {
    defaults = {
      domains = [
        { url = "https://idcs-0123456789abcdef.identity.oraclecloud.com:443" },
      ]
    }
  }

  mock_resource "oci_identity_domains_group" {
    defaults = {
      ocid = "ocid1.group.oc1..aaaaaaaaaiopsreaders"
    }
  }

  mock_resource "oci_identity_domains_user" {
    defaults = {
      id   = "aiopsreaderscimid"
      ocid = "ocid1.user.oc1..aaaaaaaaaiopsreader"
    }
  }
}

mock_provider "http" {}

variables {
  owner_alias            = "jdoe"
  compartment_ocid       = "ocid1.compartment.oc1..aaaaaaaacompartment"
  ssh_public_key         = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyMaterialForTestsAAAAAAAAAAAAAAAAA test@example.com"
  acme_email             = "ops@example.com"
  cloudflare_ipv4_ranges = ["198.51.100.0/24", "203.0.113.0/24"]
}

# ---------------------------------------------------------------------------
# The AIOps reader is opt-in. Nothing about IAM changes for an operator who
# never asked for it.
# ---------------------------------------------------------------------------

run "reader_is_off_by_default" {
  command = plan

  assert {
    condition = (
      length(data.oci_identity_domains.aiops_reader_default) == 0 &&
      length(oci_identity_domains_group.aiops_reader) == 0 &&
      length(oci_identity_domains_user.aiops_reader) == 0 &&
      length(oci_identity_domains_api_key.aiops_reader) == 0 &&
      length(oci_identity_policy.aiops_reader) == 0
    )
    error_message = "With aiops_reader_enabled unset, no IAM resource may be planned and no domain looked up."
  }

  assert {
    condition     = output.aiops_reader_user_ocid == null && output.aiops_reader_fingerprint == null
    error_message = "The reader outputs must be null when the reader is off."
  }
}

# ---------------------------------------------------------------------------
# Enabled: the identity, and above all what it may hold and what the policy
# grants.
# ---------------------------------------------------------------------------

run "reader_identity_is_api_key_only" {
  command = apply

  variables {
    aiops_reader_enabled        = true
    tenancy_ocid                = "ocid1.tenancy.oc1..aaaaaaaatenancy"
    aiops_reader_email          = "aiops@example.com"
    aiops_reader_api_public_key = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAexamplePublicKeyBody0000\n-----END PUBLIC KEY-----\n"
  }

  assert {
    condition = (
      data.oci_identity_domains.aiops_reader_default[0].compartment_id == "ocid1.tenancy.oc1..aaaaaaaatenancy" &&
      data.oci_identity_domains.aiops_reader_default[0].display_name == "Default"
    )
    error_message = "The reader belongs in the tenancy's Default identity domain."
  }

  assert {
    condition = alltrue([
      oci_identity_domains_user.aiops_reader[0].idcs_endpoint == "https://idcs-0123456789abcdef.identity.oraclecloud.com:443",
      oci_identity_domains_group.aiops_reader[0].idcs_endpoint == "https://idcs-0123456789abcdef.identity.oraclecloud.com:443",
      oci_identity_domains_api_key.aiops_reader[0].idcs_endpoint == "https://idcs-0123456789abcdef.identity.oraclecloud.com:443",
    ])
    error_message = "User, group and key must all live in the looked-up domain."
  }

  assert {
    condition     = oci_identity_policy.aiops_reader[0].compartment_id == "ocid1.tenancy.oc1..aaaaaaaatenancy"
    error_message = "A policy with an `in tenancy` statement belongs to the root compartment."
  }

  assert {
    condition = (
      anytrue([
        for e in oci_identity_domains_user.aiops_reader[0].emails :
        e.value == "aiops@example.com" && e.primary
      ])
    )
    error_message = "Identity domains refuse a user without a primary email."
  }

  assert {
    condition     = !strcontains(oci_identity_domains_api_key.aiops_reader[0].key, "PRIVATE")
    error_message = "Only the public key may reach the API key resource."
  }

  assert {
    condition = (
      one(oci_identity_domains_api_key.aiops_reader[0].user).ocid == "ocid1.user.oc1..aaaaaaaaaiopsreader" &&
      one(oci_identity_domains_api_key.aiops_reader[0].user).value == "aiopsreaderscimid"
    )
    error_message = "The API key must belong to the reader user."
  }

  # Every credential a domain user can create for itself, by name, so a
  # capability the provider adds later shows up here as a decision.
  assert {
    condition = (
      one(oci_identity_domains_user.aiops_reader[0].urnietfparamsscimschemasoracleidcsextensioncapabilities_user).can_use_api_keys &&
      !one(oci_identity_domains_user.aiops_reader[0].urnietfparamsscimschemasoracleidcsextensioncapabilities_user).can_use_auth_tokens &&
      !one(oci_identity_domains_user.aiops_reader[0].urnietfparamsscimschemasoracleidcsextensioncapabilities_user).can_use_console_password &&
      !one(oci_identity_domains_user.aiops_reader[0].urnietfparamsscimschemasoracleidcsextensioncapabilities_user).can_use_customer_secret_keys &&
      !one(oci_identity_domains_user.aiops_reader[0].urnietfparamsscimschemasoracleidcsextensioncapabilities_user).can_use_db_credentials &&
      !one(oci_identity_domains_user.aiops_reader[0].urnietfparamsscimschemasoracleidcsextensioncapabilities_user).can_use_oauth2client_credentials &&
      !one(oci_identity_domains_user.aiops_reader[0].urnietfparamsscimschemasoracleidcsextensioncapabilities_user).can_use_smtp_credentials
    )
    error_message = "The reader may hold an API key and nothing else: no console password, auth token, Customer Secret Key, SMTP credential, DB password or OAuth2 client credential."
  }

  assert {
    condition = (
      length(oci_identity_domains_group.aiops_reader[0].members) == 1 &&
      one(oci_identity_domains_group.aiops_reader[0].members).type == "User" &&
      one(oci_identity_domains_group.aiops_reader[0].members).ocid == "ocid1.user.oc1..aaaaaaaaaiopsreader"
    )
    error_message = "The reader user, and only it, must be a member of the reader group."
  }
}

run "policy_grants_exactly_the_reviewed_set" {
  command = apply

  variables {
    aiops_reader_enabled        = true
    tenancy_ocid                = "ocid1.tenancy.oc1..aaaaaaaatenancy"
    aiops_reader_email          = "aiops@example.com"
    aiops_reader_api_public_key = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAexamplePublicKeyBody0000\n-----END PUBLIC KEY-----\n"
  }

  # Changing this list is a security review, not a refactor: the README's
  # "AIOps read-only identity" section says why each line is there.
  assert {
    condition = jsonencode(oci_identity_policy.aiops_reader[0].statements) == jsonencode([
      for grant in [
        "inspect all-resources in tenancy",
        "read instances in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read vcns in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read subnets in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read security-lists in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read route-tables in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read network-security-groups in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read internet-gateways in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read nat-gateways in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read public-ips in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read vnics in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read metrics in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read log-groups in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read log-content in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
        "read audit-events in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
      ] : "Allow group id ocid1.group.oc1..aaaaaaaaaiopsreaders to ${grant}"
    ])
    error_message = "The reader policy changed. Review it against the README before updating this list."
  }

  # Independent of the exact list above, so a future edit that updates the
  # list in both places still cannot slip in a write verb or a sensitive type.
  assert {
    condition = alltrue([
      for s in oci_identity_policy.aiops_reader[0].statements :
      can(regex("^Allow group id \\S+ to (inspect|read) [a-z-]+ in (tenancy|compartment id \\S+)$", s))
    ])
    error_message = "Every reader statement must use inspect or read, on one resource type, with no where-clause."
  }

  assert {
    condition = alltrue([
      for s in oci_identity_policy.aiops_reader[0].statements :
      !can(regex("(secret|vault|key|bucket|object|-family|console-histor|instance-agent|ipsec|cpe|drg|cross-connect|virtual-circuit|peering|all-resources in compartment)", lower(s)))
    ])
    error_message = "The reader must not be granted any *-family, secrets, vaults, keys, buckets, objects, console histories, Run Command, or VPN/DRG/FastConnect types."
  }

  assert {
    condition = alltrue([
      for s in oci_identity_policy.aiops_reader[0].statements :
      startswith(s, "Allow group id ocid1.group.oc1..aaaaaaaaaiopsreaders to inspect ") if endswith(s, " in tenancy")
    ])
    error_message = "Only inspect may be tenancy-wide; every read stays in the box's compartment."
  }
}

run "compartment_that_is_the_tenancy_reads_in_tenancy" {
  command = apply

  variables {
    compartment_ocid            = "ocid1.tenancy.oc1..aaaaaaaatenancy"
    aiops_reader_enabled        = true
    aiops_reader_email          = "aiops@example.com"
    aiops_reader_api_public_key = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAexamplePublicKeyBody0000\n-----END PUBLIC KEY-----\n"
  }

  assert {
    condition     = contains(oci_identity_policy.aiops_reader[0].statements, "Allow group id ocid1.group.oc1..aaaaaaaaaiopsreaders to read instances in tenancy")
    error_message = "`compartment id <tenancy-ocid>` is not a valid location; a tenancy compartment_ocid must read `in tenancy`."
  }

  assert {
    condition     = oci_identity_policy.aiops_reader[0].compartment_id == "ocid1.tenancy.oc1..aaaaaaaatenancy"
    error_message = "Without tenancy_ocid, a tenancy compartment_ocid is the tenancy."
  }
}

run "explicit_domain_skips_the_lookup" {
  command = apply

  variables {
    aiops_reader_enabled        = true
    tenancy_ocid                = "ocid1.tenancy.oc1..aaaaaaaatenancy"
    aiops_reader_idcs_endpoint  = "https://idcs-fedcba9876543210.identity.oraclecloud.com"
    aiops_reader_email          = "aiops@example.com"
    aiops_reader_api_public_key = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAexamplePublicKeyBody0000\n-----END PUBLIC KEY-----\n"
  }

  assert {
    condition = (
      length(data.oci_identity_domains.aiops_reader_default) == 0 &&
      oci_identity_domains_user.aiops_reader[0].idcs_endpoint == "https://idcs-fedcba9876543210.identity.oraclecloud.com"
    )
    error_message = "aiops_reader_idcs_endpoint must be used as given, without a Default-domain lookup."
  }
}

# ---------------------------------------------------------------------------
# Inputs refused before anything reaches the API.
# ---------------------------------------------------------------------------

run "enabled_without_tenancy_is_refused" {
  command = plan

  variables {
    aiops_reader_enabled        = true
    aiops_reader_email          = "aiops@example.com"
    aiops_reader_api_public_key = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAexamplePublicKeyBody0000\n-----END PUBLIC KEY-----\n"
  }

  expect_failures = [
    var.tenancy_ocid,
  ]
}

run "enabled_without_email_is_refused" {
  command = plan

  variables {
    aiops_reader_enabled        = true
    tenancy_ocid                = "ocid1.tenancy.oc1..aaaaaaaatenancy"
    aiops_reader_api_public_key = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAexamplePublicKeyBody0000\n-----END PUBLIC KEY-----\n"
  }

  expect_failures = [
    var.aiops_reader_email,
  ]
}

run "enabled_without_public_key_is_refused" {
  command = plan

  variables {
    aiops_reader_enabled = true
    tenancy_ocid         = "ocid1.tenancy.oc1..aaaaaaaatenancy"
    aiops_reader_email   = "aiops@example.com"
  }

  expect_failures = [
    var.aiops_reader_api_public_key,
  ]
}

run "private_key_is_refused_even_when_disabled" {
  command = plan

  variables {
    # Built with format() so the detect-private-key hook does not match a fake key.
    aiops_reader_api_public_key = format("-----BEGIN RSA %[1]s KEY-----\nMIIEowIBAAKCAQEAexampleNotARealKey0000\n-----END RSA %[1]s KEY-----\n", "PRIVATE")
  }

  expect_failures = [
    var.aiops_reader_api_public_key,
  ]
}

run "openssh_public_key_is_refused" {
  command = plan

  variables {
    aiops_reader_enabled        = true
    tenancy_ocid                = "ocid1.tenancy.oc1..aaaaaaaatenancy"
    aiops_reader_email          = "aiops@example.com"
    aiops_reader_api_public_key = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQexample test@example.com"
  }

  expect_failures = [
    var.aiops_reader_api_public_key,
  ]
}
