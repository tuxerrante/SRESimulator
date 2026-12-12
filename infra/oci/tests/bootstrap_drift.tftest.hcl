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
}

mock_provider "http" {}

# Cloudflare ranges are supplied explicitly so that no test performs a network
# fetch. local.fetch_cloudflare_ipv4 then evaluates false and the data source
# is never read.
variables {
  owner_alias            = "jdoe"
  compartment_ocid       = "ocid1.compartment.oc1..aaaaaaaacompartment"
  ssh_public_key         = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyMaterialForTestsAAAAAAAAAAAAAAAAA test@example.com"
  acme_email             = "ops@example.com"
  cloudflare_ipv4_ranges = ["198.51.100.0/24", "203.0.113.0/24"]
}

# ---------------------------------------------------------------------------
# Bootstrap drift on a running box.
#
# Every other file here only plans a box that does not exist yet, and
# ignore_changes never applies to a create, so none of them can tell whether
# compute.tf still ignores metadata. These runs share one state: "launch"
# applies the box, and the plan after it changes a bootstrap input against
# that state.
#
# The assertions are on values, not on the planned action. mock_provider plans
# without the provider's own replace rules, so under mocks a metadata change
# would read as an in-place update rather than the replacement the real API
# forces; what both have in common is that the planned metadata follows the
# new input. That is what fails here when metadata leaves ignore_changes.
# ---------------------------------------------------------------------------

run "launch" {
  command = apply

  assert {
    condition     = oci_core_instance.k3s.metadata.user_data == local.user_data
    error_message = "The box must launch with the current template."
  }
}

run "an_ssh_key_change_leaves_the_running_box_alone" {
  command = plan

  variables {
    ssh_public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIRotatedKeyMaterialForTestsAAAAAAAAAAAAAAAAA test@example.com"
  }

  assert {
    condition     = oci_core_instance.k3s.metadata.ssh_authorized_keys == "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyMaterialForTestsAAAAAAAAAAAAAAAAA test@example.com"
    error_message = "A new SSH key reached the running instance's metadata. OCI cannot update it in place, so the real plan replaces the box and wipes the cluster; metadata must stay in ignore_changes."
  }

  # The key is rendered into user_data too, so the template really did change
  # and the box still carries the payload it booted with.
  assert {
    condition     = oci_core_instance.k3s.metadata.user_data != local.user_data
    error_message = "The running instance's user_data followed the re-rendered template; metadata must stay in ignore_changes."
  }

  assert {
    condition     = oci_core_instance.k3s.id == run.launch.instance_id
    error_message = "A bootstrap input change must not replace the instance."
  }
}
