import { describe, expect, it } from "vitest";
import { actsOnCluster, appliesChange } from "@shared/clusterActions";

describe("appliesChange", () => {
  it.each([
    "oc adm certificate approve csr-abc",
    "oc get csr -o name | xargs oc adm certificate approve",
    "kubectl certificate deny csr-abc",
    "oc adm policy add-role-to-user view dev-1 -n shop",
    "oc adm upgrade --to=4.21.3",
    "oc adm -n shop policy add-role-to-user view dev-1",
    "oc adm --context admin certificate approve csr-abc",
    "oc adm prune images --confirm",
    "oc adm taint nodes w-1 a=b:NoSchedule --dry-run=none",
  ])("takes `%s` for a change", (command) => {
    expect(appliesChange(command)).toBe(true);
  });

  it.each([
    "oc adm",
    "oc adm --help",
    "oc adm -n shop top pods",
    "oc adm top pods -A",
    "oc adm upgrade",
    "oc adm policy who-can get pods",
    "oc adm policy scc-subject-review -f pod.yaml",
    "oc adm policy add-role-to-user view dev-1 --dry-run=client",
    "oc adm certificate approve -h",
    "oc adm prune builds",
    "oc adm wait-for-stable-cluster",
    "oc get csr csr-abc -o yaml",
    "oc debug node/m-0 -- chroot /host systemctl restart kubelet",
  ])("does not take `%s` for one", (command) => {
    expect(appliesChange(command)).toBe(false);
  });
});

describe("actsOnCluster", () => {
  it("takes state changes, node shells and admin verbs, not watches or adm top", () => {
    expect(actsOnCluster("oc delete machine m-2 -n openshift-machine-api")).toBe(true);
    expect(actsOnCluster("oc debug node/m-0 -- chroot /host chmod 644 /etc/kubernetes/kubelet.conf")).toBe(true);
    expect(actsOnCluster("oc adm certificate approve csr-abc")).toBe(true);
    expect(actsOnCluster("oc adm top nodes")).toBe(false);
    expect(actsOnCluster("oc get machines -w")).toBe(false);
  });

  it.each([
    "az resource update --ids /subscriptions/s/gadgets/demo --set properties.color=blue",
    "az storage container create \\\n  --account-name demo -n uploads",
    "az tag create --resource-id /subscriptions/s/gadgets/demo --tags 'team=blue one'",
    "helm rollback web 3 -n shop",
    "oc rsh -n db postgres-0 pg_ctl restart",
    "oc debug node/m-0 -- chroot /host sh -c 'cat a > /etc/b'",
    "oc debug node/m-0 -- chroot /host systemctl restart kubelet",
    "oc -n openshift-etcd exec etcd-0 -c etcdctl -- etcdctl alarm disarm",
    "oc adm upgrade --to=4.21.3",
    "oc create configmap web --from-file=a -n shop --dry-run=client -o yaml | oc apply -f -",
    "oc debug node/m-0 -- chroot /host etcdctl member remove 8e9e05c5",
    "oc secrets link builder pull-secret -n shop",
    "oc policy -n shop add-role-to-user view system:serviceaccount:shop:web",
    "kubectl rollout -n shop undo deployment/web",
    "oc rollout latest dc/web -n shop",
    "oc policy add-role-to-user view system:serviceaccount:shop:web -n shop",
    "oc tag shop/web:1.4 shop/web:prod",
    "oc import-image web:1.4 -n shop --confirm",
    "oc expose svc/web -n shop",
    "kubectl autoscale deploy web --min=2 --max=5 -n shop",
    "oc debug node/m-0 -- chroot /host journalctl --vacuum-size=200M",
    "oc debug node/m-0 -- chroot /host mount -o remount,rw /var",
    "oc debug node/m-0 -- chroot /host sysctl -p /etc/sysctl.d/99-x.conf",
    "oc debug node/m-0\nchroot /host\nchmod 644 /etc/kubernetes/kubelet.conf",
    "oc exec web-1 -- curl -d '{}' http://localhost/-/reload",
    "oc exec web-1 -- curl -sX POST http://localhost/-/reload",
    "az aks nodepool operation-abort -g rg --cluster-name c -n apps",
    "az network firewall policy rule-collection-group collection add-filter-collection -g rg",
    "az aks command invoke -g rg -n c --command 'kubectl delete pod web-1'",
    "az vm run-command invoke -g rg -n vm-1 --scripts 'cat /tmp/a > /etc/b'",
    "az vm run-command invoke -g rg -n vm-1 --scripts \"curl -X POST http://localhost/-/reload\"",
    "oc get csr -o name | xargs oc adm certificate approve",
    "oc get nodes -o name | xargs -I {} oc debug {} -- chroot /host systemctl restart kubelet",
    "oc get pods -o name | xargs -n 1 -r oc delete",
    "for n in w-1 w-2; do oc adm uncordon $n; done",
    "if true; then oc delete pod web-1; fi",
    "oc adm upgrade channel stable-4.21",
    "oc exec web-1 -- curl -X 'POST' http://localhost/-/reload",
    "oc exec web-1 -- wget -qO- --post-data=a http://localhost/-/reload",
    "az rest --method PATCH --url https://management.azure.com/x",
    "helm --kube-context prod -n shop rollback web 3",
  ])("counts `%s` as an action", (command) => {
    expect(actsOnCluster(command)).toBe(true);
  });

  it.each([
    "az storage container list --account-name demo -o table",
    "az aks show -g rg -n update",
    "helm get values upgrade -n shop",
    "oc adm node-logs --role=master --path=kube-apiserver/audit.log | grep update",
    "oc adm upgrade",
    "oc debug node/m-0",
    "oc debug node/m-0 -- chroot /host etcdctl endpoint health --cluster",
    "oc policy who-can create pods -n shop",
    "kubectl rollout -n shop status deployment/web",
    "oc expose svc/web -n shop --dry-run=client -o yaml",
    "oc debug node/m-0 -- chroot /host sh -c 'systemctl status kubelet; journalctl -u kubelet | tail -5' 2>/dev/null",
    "oc -n shop exec web-1 -c app -- dig +tcp a.example.com",
    "oc rsh -n openshift-etcd -c etcdctl etcd-0 etcdctl member list -w table",
    "oc patch deploy web -n shop --dry-run=server -p '{}'",
    "oc debug node/m-0 -- chroot /host journalctl -u kubelet | grep -E 'pleg|error'",
    "oc debug node/m-0 -- chroot /host sh -c 'grep -E \"a|b\" /var/log/x'",
    "oc debug node/m-0 -- \\\n  chroot /host cat /etc/a",
    "oc debug node/m-0\nchroot /host\nls /etc",
    "oc exec web-1 -- curl -X GET http://localhost/x",
    "az account set --subscription x",
    "az aks update --help",
    "az aks command invoke -g rg -n c --command 'kubectl get pods -A'",
    "az vm run-command invoke -g rg -n vm-1 --command-id RunShellScript --scripts 'ss -tlnp | grep 53' 'ip route' 2>&1",
    "az aks command invoke -g rg -n c -c \"kubectl logs web-1 -n shop | grep -E 'a|b'\"",
    "oc get pods -o name | xargs -n1 oc describe",
    "oc exec web-1 -- curl -X 'GET' http://localhost/x",
    "oc exec web-1 -- curl -sXGET http://localhost/x",
    "oc exec web-1 -- wget -qO- http://api:8080/health",
    "oc exec db-1 -- pg_isready -U app",
    "oc rollback web -o json",
    "for n in w-1 w-2; do oc get node $n; done",
    "az rest --url https://management.azure.com/x",
  ])("does not count `%s`: it only reads", (command) => {
    expect(actsOnCluster(command)).toBe(false);
  });
});
