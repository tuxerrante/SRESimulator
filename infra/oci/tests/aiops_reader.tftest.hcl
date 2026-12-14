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

  mock_resource "oci_identity_group" {
    defaults = {
      id = "ocid1.group.oc1..aaaaaaaaaiopsreaders"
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
      length(oci_identity_group.aiops_reader) == 0 &&
      length(oci_identity_user.aiops_reader) == 0 &&
      length(oci_identity_user_group_membership.aiops_reader) == 0 &&
      length(oci_identity_user_capabilities_management.aiops_reader) == 0 &&
      length(oci_identity_api_key.aiops_reader) == 0 &&
      length(oci_identity_policy.aiops_reader) == 0
    )
    error_message = "With aiops_reader_enabled unset, no IAM resource may be planned."
  }

  assert {
    condition     = output.aiops_reader_user_ocid == null && output.aiops_reader_fingerprint == null
    error_message = "The reader outputs must be null when the reader is off."
  }
}

# ---------------------------------------------------------------------------
# Enabled: the identity, and above all what the policy grants.
# ---------------------------------------------------------------------------

run "reader_identity_lives_in_the_tenancy" {
  command = apply

  variables {
    aiops_reader_enabled        = true
    tenancy_ocid                = "ocid1.tenancy.oc1..aaaaaaaatenancy"
    aiops_reader_email          = "aiops@example.com"
    aiops_reader_api_public_key = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAexamplePublicKeyBody0000\n-----END PUBLIC KEY-----\n"
  }

  assert {
    condition = (
      oci_identity_group.aiops_reader[0].compartment_id == "ocid1.tenancy.oc1..aaaaaaaatenancy" &&
      oci_identity_user.aiops_reader[0].compartment_id == "ocid1.tenancy.oc1..aaaaaaaatenancy" &&
      oci_identity_policy.aiops_reader[0].compartment_id == "ocid1.tenancy.oc1..aaaaaaaatenancy"
    )
    error_message = "IAM users, groups and a policy with an `in tenancy` statement belong to the root compartment."
  }

  assert {
    condition     = oci_identity_user.aiops_reader[0].email == "aiops@example.com"
    error_message = "Identity-domain tenancies refuse a user without an email."
  }

  assert {
    condition     = !strcontains(oci_identity_api_key.aiops_reader[0].key_value, "PRIVATE")
    error_message = "Only the public key may reach the API key resource."
  }

  assert {
    condition = (
      oci_identity_user_capabilities_management.aiops_reader[0].can_use_api_keys &&
      !oci_identity_user_capabilities_management.aiops_reader[0].can_use_auth_tokens &&
      !oci_identity_user_capabilities_management.aiops_reader[0].can_use_console_password &&
      !oci_identity_user_capabilities_management.aiops_reader[0].can_use_customer_secret_keys &&
      !oci_identity_user_capabilities_management.aiops_reader[0].can_use_smtp_credentials
    )
    error_message = "The reader may hold an API key and nothing else: no console password, auth token, Customer Secret Key or SMTP credential."
  }

  assert {
    condition = (
      oci_identity_user_group_membership.aiops_reader[0].group_id == oci_identity_group.aiops_reader[0].id &&
      oci_identity_user_group_membership.aiops_reader[0].user_id == oci_identity_user.aiops_reader[0].id
    )
    error_message = "The reader user must be a member of the reader group."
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
      "Allow group id ocid1.group.oc1..aaaaaaaaaiopsreaders to inspect all-resources in tenancy",
      "Allow group id ocid1.group.oc1..aaaaaaaaaiopsreaders to read instances in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
      "Allow group id ocid1.group.oc1..aaaaaaaaaiopsreaders to read virtual-network-family in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
      "Allow group id ocid1.group.oc1..aaaaaaaaaiopsreaders to read metrics in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
      "Allow group id ocid1.group.oc1..aaaaaaaaaiopsreaders to read log-groups in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
      "Allow group id ocid1.group.oc1..aaaaaaaaaiopsreaders to read log-content in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
      "Allow group id ocid1.group.oc1..aaaaaaaaaiopsreaders to read audit-events in compartment id ocid1.compartment.oc1..aaaaaaaacompartment",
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
      !can(regex("(secret|vault|key|bucket|object|instance-family|console-histor|instance-agent|all-resources in compartment)", lower(s)))
    ])
    error_message = "The reader must not be granted anything on secret-family, vaults, keys, buckets, objects, instance-family, console histories or Run Command."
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
    condition     = oci_identity_user.aiops_reader[0].compartment_id == "ocid1.tenancy.oc1..aaaaaaaatenancy"
    error_message = "Without tenancy_ocid, a tenancy compartment_ocid is the tenancy."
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
    aiops_reader_api_public_key = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAexampleNotARealKey0000\n-----END RSA PRIVATE KEY-----\n"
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
