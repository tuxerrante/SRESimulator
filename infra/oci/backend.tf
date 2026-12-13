terraform {
  # Cloudflare R2 through its S3-compatible endpoint,
  # https://<account_id>.r2.cloudflarestorage.com with region `auto`. The state
  # lives off OCI on purpose: losing the tenancy must not take the description
  # of the tenancy with it.
  #
  # Partial config: bucket, region, endpoint and credentials are supplied at
  # init time by `make oci-infra-init`, which reads .oci-backend.env. See
  # README.md. The flags below are the same for R2 and for the OCI Object
  # Storage bucket the state used to live in, which is what keeps a rollback
  # to that bucket a `make oci-infra-reinit` with the old env file.
  #
  # skip_s3_checksum drops the SHA256 checksum Terraform asks the AWS SDK to
  # compute -- x-amz-checksum-sha256 plus x-amz-sdk-checksum-algorithm,
  # measured on Terraform 1.16.3 with a logging stub endpoint. R2's S3 API lists
  # SHA-256 as a composite (multipart) checksum only, and OCI's S3 shim
  # rejected it outright.
  #
  # It does not leave the request checksum-free. On the same stub, with the
  # flag set, PutObject still carries the SDK's own default full-object
  # x-amz-checksum-crc32 -- also composite-only on R2. The remedy is the SDK's
  # own switch rather than anything in this file --
  # AWS_REQUEST_CHECKSUM_CALCULATION=when_required removes the header
  # entirely, verified on the same stub, and oci-infra-* export it for exactly
  # that reason.
  #
  # Credentials are an R2 API token's S3 key pair (Object Read & Write, scoped
  # to the state bucket), read from AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY.
  # Never pass them as -backend-config: terraform writes every backend setting,
  # secret_key included, in plain text into .terraform/terraform.tfstate
  # (measured on 1.16.3).
  #
  # Dropping this file entirely falls back to local state with no other change.
  backend "s3" {
    # There is no `key` here, and that is deliberate. A static key is used by
    # any init that does not override it -- including a bare `terraform init`
    # run by hand -- so it would hand two operators the same state object and
    # the second apply would propose destroying the first one's box. That is
    # the hazard the Makefile's alias-derived key exists to remove, and a
    # default here would reinstate it behind the Makefile's back.
    #
    # Omitted, terraform fails closed rather than guessing: init stops with
    # `The attribute "key" is required by the backend` (verified against
    # Terraform 1.16.3). `bucket` and `region` are absent for the same reason.

    # State locking. Without it two operators sharing a key -- which the
    # Makefile's OCI_STATE_KEY makes possible on purpose, for a second machine
    # driving the same box -- can plan and apply concurrently and the second
    # write silently discards the first. R2 has no object versioning to
    # recover the lost write afterwards; the Makefile's pre-apply backup is the
    # stand-in, and it does not stop the race either.
    #
    # use_lockfile is Terraform's backend-native lock: a <key>.tflock object
    # written with `If-None-Match: *`, so the mutual exclusion is the object
    # store's conditional create, not a side table. Confirmed to be the actual
    # wire behaviour on Terraform 1.16.3 against a logging stub endpoint -- PUT
    # <key>.tflock with if-none-match: *, GET it on release, DELETE it -- and a
    # second plan against a held lock fails with 412 PreconditionFailed. That
    # is why versions.tf floors at 1.10, where the option was introduced.
    #
    # R2 documents If-None-Match on PutObject as supported and evaluated
    # atomically against the committed bucket state. That is documentation,
    # not a test of the real bucket: `make oci-infra-lock-probe` runs the
    # lock's PUT/GET/PUT/DELETE lifecycle against it and must report 412 on
    # the second create before the lock is trusted.
    use_lockfile = true

    # Neither R2 nor OCI is AWS: `auto` is not an AWS region name, and there is
    # no STS, IAM or EC2 metadata service to validate the key, look up an
    # account ID or find credentials with. Path-style URLs keep the bucket in
    # the path of the composed endpoint, the form Cloudflare's own R2 backend
    # example uses.
    use_path_style              = true
    skip_region_validation      = true
    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
  }
}
