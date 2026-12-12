output "public_ip" {
  description = "Reserved public IP of the k3s box: the DNS A-record target (proxied on Cloudflare, plain on a direct edge)."
  value       = oci_core_public_ip.k3s.ip_address
}

output "instance_id" {
  description = "OCID of the compute instance."
  value       = oci_core_instance.k3s.id
}

output "instance_name" {
  description = "Display name of the compute instance."
  value       = oci_core_instance.k3s.display_name
}

output "availability_domain" {
  description = "Availability domain the instance landed in. Note it before a rebuild: A1 capacity is not uniform across ADs."
  value       = local.availability_domain
}

output "network_security_group_id" {
  description = "OCID of the NSG attached to the instance VNIC."
  value       = oci_core_network_security_group.instance.id
}

output "ssh_command" {
  description = "SSH into the box. Requires ssh_allowed_cidrs to include your address."
  value       = "ssh ${local.operator_username}@${oci_core_public_ip.k3s.ip_address}"
}

output "kubeconfig_command" {
  description = "Fetch a kubeconfig that talks to the API through an SSH tunnel."
  # No -C. README.md's workflow runs `cd infra/oci` first, so `-C infra/oci`
  # would resolve to infra/oci/infra/oci and fail for the reader most likely to
  # copy this line. The bare target is defined in both this root's Makefile and
  # the repository-root wrapper, so it works from either directory.
  value = "make tf-oci-kubeconfig"
}

output "api_tunnel_command" {
  description = "Open the SSH tunnel the kubeconfig expects. Port 6443 is closed at the NSG by design."
  value       = "ssh -N -L 6443:127.0.0.1:6443 ${local.operator_username}@${oci_core_public_ip.k3s.ip_address}"
}

output "post_apply_checklist" {
  description = "Manual steps that Terraform deliberately does not perform."
  value       = <<-EOT
    Free-tier box is up at ${oci_core_public_ip.k3s.ip_address}.

    Terraform stops here on purpose. The remaining steps touch DNS, a third
    party, and a live certificate authority, none of which belong in state.

%{if var.restrict_ingress_to_cloudflare~}
     1. Cloudflare: create a PROXIED A record for your apex pointing at
        ${oci_core_public_ip.k3s.ip_address}. Leave the proxy on -- it is the
        only realistic DDoS mitigation at this budget, and restricting 80/443
        to Cloudflare's ranges (the default here) means a grey-clouded record
        simply will not answer.

     2. Confirm the origin is not reachable directly:
          curl -sS --max-time 10 http://${oci_core_public_ip.k3s.ip_address}/
        should hang or refuse from a non-Cloudflare address.
%{else~}
     1. Direct edge: 80/443 are open to the internet. A release deployed in
        Cloudflare mode still trusts client-supplied CF-Connecting-IP, so it
        must already run with OCI_EDGE=direct and TRUSTED_CLIENT_IP_HEADER
        x-real-ip (docs/operations/oci/README.md, "Direct edge"); switch it
        before this apply, or now with make oci-refresh OCI_EDGE=direct. A
        fresh box with no release can deploy in either order.
        At your DNS provider, point a plain A record for the app hostname at
        ${oci_core_public_ip.k3s.ip_address}, and confirm the record from the
        repository root:
          make oci-dns-check OCI_EDGE=direct OCI_INGRESS_HOST=<hostname>
        There is no DDoS shield in front of the box and this IP is public.

     2. Port 80 stays open only for the HTTPS redirect and Let's Encrypt
        HTTP-01; Traefik answers it with a permanent redirect to 443.
%{endif~}

     3. Wait for cloud-init, then check k3s came up with the intended Traefik:
          ssh ${local.operator_username}@${oci_core_public_ip.k3s.ip_address}
          sudo cloud-init status --wait
          kubectl -n kube-system get ds,deploy
        Expect NO svclb DaemonSet and NO "traefik" Service. If you see either,
        the HelmChartConfig did not apply -- read
        /var/log/cloud-init-output.log before doing anything else.

     4. Verify the client IP survives. values-oci.yaml enables
        backend.auth.requireAnonymousClientIp, so a wrong answer fails closed
        and takes anonymous Easy mode down.

        Not from Traefik's own log: the chart leaves the access log disabled
        and traefik-config.yaml does not turn it on, so
        `logs deploy/traefik` prints startup lines and says nothing about any
        request. Ask a backend that echoes the headers it was handed:
          kubectl create namespace ip-probe
          kubectl -n ip-probe create deployment whoami \
            --image=traefik/whoami:v1.10.2
          kubectl -n ip-probe expose deployment whoami --port=80
          kubectl -n ip-probe create ingress whoami --class=traefik \
            --rule="probe.invalid/*=whoami:80"
          kubectl -n ip-probe rollout status deploy/whoami --timeout=180s
          node_ip=$(kubectl get nodes -o wide --no-headers | awk '{print $6}')
          kubectl -n ip-probe run client --restart=Never \
            --image=curlimages/curl:8.13.0 \
            -- curl -sk -H "Host: probe.invalid" "https://$node_ip/"
          kubectl -n ip-probe logs -f client
          kubectl -n ip-probe get pod client -o jsonpath='{.status.podIP}{"\n"}'
        X-Real-Ip in the echoed headers must equal the client pod's address.
        A Ready backend is not yet a programmed route -- Traefik reconciles
        Ingresses asynchronously, so a first 404 means retry, not failure.

        The request has to come from a genuine non-loopback source. Curling
        from the box proves nothing: loopback takes the "-i lo -j ACCEPT" path
        and reports an address no external caller can produce. Your own
        machine cannot reach the origin directly either, since 80/443 admit
        only Cloudflare's ranges by default -- which leaves a pod as the
        closest thing to an external client available before DNS exists.

%{if var.restrict_ingress_to_cloudflare~}
        The app itself trusts only CF-Connecting-IP
        (frontend.trustedClientIpHeader in values-oci.yaml), which the pod
        probe cannot produce. Once DNS resolves, give the whoami Ingress a
        proxied hostname, request it from your own machine, and check that
        the echoed Cf-Connecting-Ip equals your public address.
%{else~}
        On a direct edge the app trusts X-Real-Ip
        (frontend.trustedClientIpHeader in values-oci-direct.yaml), and 443
        is open, so probe it from your own machine with a forged copy:
          curl -sk -H "X-Real-Ip: 192.0.2.1" \
            --resolve probe.invalid:443:${oci_core_public_ip.k3s.ip_address} \
            https://probe.invalid/
        The echoed X-Real-Ip must be your public address, not 192.0.2.1.
%{endif~}
        Keep the ip-probe namespace until that check passes; then remove it:
          kubectl delete namespace ip-probe

     5. Only once DNS resolves: let Traefik order a certificate, and watch it.
          kubectl -n kube-system logs deploy/traefik -f | grep -i acme

    Back up state now: terraform state pull > backup-$(date +%F).tfstate
  EOT
}
