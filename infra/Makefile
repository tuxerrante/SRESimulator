.PHONY: help bootstrap pull-secret preflight init init-local init-isolated validate test plan apply destroy kubeconfig fmt output

OWNER_ALIAS ?=
CLUSTER_FLAVOR ?=
TF_VAR_FLAGS := $(if $(OWNER_ALIAS),-var owner_alias=$(OWNER_ALIAS),) $(if $(CLUSTER_FLAVOR),-var cluster_flavor=$(CLUSTER_FLAVOR),)
CONFIRM_APPLY ?=
CONFIRM_DESTROY ?=
LOCATION ?= eastus
SQL_SERVER_NAME ?=
TF_BACKEND_ENV_FILE ?= .tf-backend.env
PULL_SECRET_ENV_FILE ?=
PULL_SECRET_PATH ?=
AOAI_MODEL_NAME ?= gpt-5.6-terra
AOAI_MODEL_VERSION ?= 2026-07-09
AOAI_SKU_NAME ?= GlobalStandard
ENABLE_SQL_FREE_TIER ?= false

# Backend config – override these or supply via -backend-config at init time
TF_STATE_RG           ?= tfstate-rg
TF_STATE_ACCOUNT      ?=
TF_STATE_CONTAINER    ?= tfstate
TF_STATE_KEY          ?= $(if $(OWNER_ALIAS),$(OWNER_ALIAS)-test-sre-simulator.tfstate,sre-simulator.tfstate)
GENEVA_SUPPRESSION_ACCESS_CONFIRMED ?= false

-include $(TF_BACKEND_ENV_FILE)

help: ## Show this help
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-24s\033[0m %s\n", $$1, $$2}'

bootstrap: ## Create Azure Storage Account for Terraform remote state (one-time)
	@if [ -z "$(TF_STATE_ACCOUNT)" ]; then \
		echo "Set TF_STATE_ACCOUNT to a globally unique storage account name."; \
		exit 1; \
	fi
	az group create --name "$(TF_STATE_RG)" --location "$(LOCATION)" --tags purpose=terraform-state
	az storage account create \
		--name "$(TF_STATE_ACCOUNT)" \
		--resource-group "$(TF_STATE_RG)" \
		--location "$(LOCATION)" \
		--sku Standard_LRS \
		--min-tls-version TLS1_2 \
		--allow-blob-public-access false \
		--tags purpose=terraform-state
	az storage container create \
		--name "$(TF_STATE_CONTAINER)" \
		--account-name "$(TF_STATE_ACCOUNT)"
	@echo "Terraform backend storage ready."
	@echo "To use this storage account for the Terraform backend, run:"
	@echo "  make azure-infra-init TF_STATE_ACCOUNT=\"$(TF_STATE_ACCOUNT)\""

pull-secret: ## Extract PULL_SECRET JSON from a user-provided env source
	@PULL_SECRET_ENV_FILE="$(PULL_SECRET_ENV_FILE)" \
	PULL_SECRET_PATH="$(PULL_SECRET_PATH)" \
	python3 ./scripts/extract_pull_secret.py

preflight: ## Run Azure preflight checks for final isolated environment
	@OWNER_ALIAS="$(OWNER_ALIAS)" \
	CLUSTER_FLAVOR="$(CLUSTER_FLAVOR)" \
	LOCATION="$(LOCATION)" \
	TF_STATE_KEY="$(TF_STATE_KEY)" \
	TF_STATE_RG="$(TF_STATE_RG)" \
	TF_STATE_ACCOUNT="$(TF_STATE_ACCOUNT)" \
	TF_STATE_CONTAINER="$(TF_STATE_CONTAINER)" \
	TF_BACKEND_ENV_FILE="$(TF_BACKEND_ENV_FILE)" \
	SQL_SERVER_NAME="$(SQL_SERVER_NAME)" \
	AOAI_MODEL_NAME="$(AOAI_MODEL_NAME)" \
	AOAI_MODEL_VERSION="$(AOAI_MODEL_VERSION)" \
	AOAI_SKU_NAME="$(AOAI_SKU_NAME)" \
	ENABLE_SQL_FREE_TIER="$(ENABLE_SQL_FREE_TIER)" \
	GENEVA_SUPPRESSION_ACCESS_CONFIRMED="$(GENEVA_SUPPRESSION_ACCESS_CONFIRMED)" \
	./scripts/tf-preflight.sh

init: ## Initialize Terraform (requires TF_STATE_ACCOUNT for remote state)
	@if [ -z "$(TF_STATE_ACCOUNT)" ]; then \
		echo "TF_STATE_ACCOUNT is required. Run 'make azure-infra-bootstrap' first, then:"; \
		echo "  make azure-infra-init TF_STATE_ACCOUNT=<your-storage-account>"; \
		echo ""; \
		echo "To skip remote state (local-only dev), run:"; \
		echo "  terraform init -backend=false"; \
		exit 1; \
	fi
	terraform init \
		-backend-config="storage_account_name=$(TF_STATE_ACCOUNT)" \
		-backend-config="resource_group_name=$(TF_STATE_RG)" \
		-backend-config="container_name=$(TF_STATE_CONTAINER)" \
		-backend-config="key=$(TF_STATE_KEY)"

init-local: ## Initialize Terraform without remote backend (validation/testing only)
	terraform init -backend=false

init-isolated: ## Initialize Terraform with per-owner isolated state key
	@if [ -z "$(OWNER_ALIAS)" ]; then \
		echo "OWNER_ALIAS is required (expected aaffinit for final environment)."; \
		exit 1; \
	fi
	@$(MAKE) init \
		OWNER_ALIAS="$(OWNER_ALIAS)" \
		TF_STATE_ACCOUNT="$(TF_STATE_ACCOUNT)" \
		TF_STATE_RG="$(TF_STATE_RG)" \
		TF_STATE_CONTAINER="$(TF_STATE_CONTAINER)" \
		TF_STATE_KEY="$(OWNER_ALIAS)-test-sre-simulator.tfstate"

validate: ## Validate Terraform configuration
	terraform validate

fmt: ## Format Terraform files
	terraform fmt -recursive

test: ## Run Terraform native tests (requires TF >= 1.7, no credentials needed)
	@TF_VER=$$(terraform version -json 2>/dev/null | sed -n 's/.*"terraform_version":[[:space:]]*"\([^"]*\)".*/\1/p'); \
	MAJOR=$$(echo "$$TF_VER" | cut -d. -f1); \
	MINOR=$$(echo "$$TF_VER" | cut -d. -f2); \
	if [ -z "$$TF_VER" ]; then \
		echo "Unable to detect terraform version from 'terraform version -json'."; \
		exit 1; \
	fi; \
	if [ "$$MAJOR" -lt 1 ] || { [ "$$MAJOR" -eq 1 ] && [ "$$MINOR" -lt 7 ]; }; then \
		echo "terraform test with mock_provider requires Terraform >= 1.7.0 (found $$TF_VER)"; \
		exit 1; \
	fi
	terraform test

plan: ## Generate and show an execution plan
	terraform plan $(TF_VAR_FLAGS) -out=tfplan

apply: ## Apply the saved plan (run azure-infra-plan first)
	@if [ -z "$(OWNER_ALIAS)" ]; then \
		echo "OWNER_ALIAS is required for azure-infra-apply."; \
		echo "Example: make azure-infra-apply OWNER_ALIAS=aaffinit CONFIRM_APPLY=aaffinit"; \
		exit 1; \
	fi
	@if [ ! -f tfplan ]; then \
		echo "tfplan not found. Run 'make azure-infra-plan OWNER_ALIAS=$(OWNER_ALIAS)' first."; \
		exit 1; \
	fi
	@if [ "$(CONFIRM_APPLY)" != "$(OWNER_ALIAS)" ]; then \
		echo "REFUSED: missing manual confirmation for apply."; \
		echo "Re-run with CONFIRM_APPLY=$(OWNER_ALIAS)"; \
		exit 1; \
	fi
	terraform apply tfplan
	@echo ""
	@terraform output -raw post_apply_checklist 2>/dev/null || true

destroy: ## Destroy all managed infrastructure
	@if [ -z "$(OWNER_ALIAS)" ]; then \
		echo "OWNER_ALIAS is required for azure-infra-destroy."; \
		echo "Example: make azure-infra-destroy OWNER_ALIAS=aaffinit CONFIRM_DESTROY=aaffinit-test-rg"; \
		exit 1; \
	fi
	@case " $(TF_VAR_FLAGS) " in *" -auto-approve "*|*" --auto-approve "*) \
		echo "REFUSED: -auto-approve is not allowed for destructive operations."; \
		exit 1; \
	esac
	@if [ "$(CONFIRM_DESTROY)" != "$(OWNER_ALIAS)-test-rg" ]; then \
		echo "REFUSED: missing manual confirmation for destroy."; \
		echo "Re-run with CONFIRM_DESTROY=$(OWNER_ALIAS)-test-rg"; \
		exit 1; \
	fi
	terraform destroy $(TF_VAR_FLAGS)

kubeconfig: ## Extract kubeconfig from the active cluster flavor
	@set -e; \
	FLAVOR=$$(terraform output -raw cluster_flavor); \
	RG=$$(terraform output -raw resource_group_name); \
	if [ "$$FLAVOR" = "aks" ]; then \
		CLUSTER=$$(terraform output -raw aks_cluster_name); \
	else \
		CLUSTER=$$(terraform output -raw aro_cluster_name); \
	fi; \
	KUBECONFIG_PATH="$$HOME/.kube/$$CLUSTER"; \
	if [ "$$FLAVOR" = "aks" ]; then \
		az aks get-credentials \
			--resource-group "$$RG" \
			--name "$$CLUSTER" \
			--file "$$KUBECONFIG_PATH" \
			--overwrite-existing >/dev/null; \
	else \
		API=$$(az aro show -g "$$RG" -n "$$CLUSTER" --query apiserverProfile.url -o tsv); \
		PASS=$$(az aro list-credentials -g "$$RG" -n "$$CLUSTER" --query kubeadminPassword -o tsv); \
		KUBECONFIG="$$KUBECONFIG_PATH" oc login "$$API" -u kubeadmin -p "$$PASS" --insecure-skip-tls-verify=true >/dev/null; \
	fi; \
	echo "Kubeconfig written to $$KUBECONFIG_PATH"; \
	echo "Usage: export KUBECONFIG=$$KUBECONFIG_PATH"

output: ## Show all Terraform outputs
	terraform output
