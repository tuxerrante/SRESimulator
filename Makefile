# Build interface for the SRE Simulator. `make help` lists the public targets,
# one section per file under make/.
#
# Unprefixed targets are cloud-neutral: local development, quality gates,
# releases and images. oci-* and azure-* act on that cloud and live in
# make/oci.mk and make/azure.mk.
# From PATH: macOS keeps bash 3.2 in /bin, so recipes must still run on it.
SHELL := bash
.DEFAULT_GOAL := help

include make/common.mk
include make/dev.mk
include make/quality.mk
include make/release.mk
include make/oci.mk
include make/azure.mk
