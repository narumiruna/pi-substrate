import { execFile, execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const random = () => randomBytes(24).toString("hex")
const deploy = (name) => join(import.meta.dirname, "../../deploy", name)

export async function withKind(image, test) {
  if (!/^[a-z0-9][a-z0-9._:/-]*$/i.test(image)) throw new Error("Expected a local image tag")
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-host-"))
  const name = `pi-host-${random().slice(0, 16)}`
  const config = join(dir, "kubeconfig")
  // Never merge with an ambient kubeconfig or share the kind network.
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    KUBECONFIG: config,
    KIND_EXPERIMENTAL_PROVIDER: "docker",
    KIND_EXPERIMENTAL_DOCKER_NETWORK: name,
  }
  const run = (cmd, args, input) =>
    execFileSync(cmd, args, { env, cwd: dir, input, encoding: "utf8", timeout: 390_000 })
  const flags = ["--kubeconfig", config, "--context", `kind-${name}`]
  const kubectl = (...args) => run("kubectl", [...flags, ...args])
  const create = (input) => run("kubectl", [...flags, "create", "-f", "-"], input)
  async function client(...args) {
    const { stdout } = await promisify(execFile)(
      "kubectl",
      [...flags, "exec", "client", "--", "node", "/test/client.mjs", ...args],
      { env, timeout: 90_000 },
    )
    const result = JSON.parse(stdout)
    console.log(...args, result)
    return result
  }
  function install(file) {
    let manifest = readFileSync(file, "utf8")
    manifest = manifest.replace("image: pi-agent-host:test", `image: ${image}`)
    // Keep the real HPA target, limits and controller sync period.
    manifest = manifest.replace("stabilizationWindowSeconds: 300", "stabilizationWindowSeconds: 45")
    create(manifest)
  }

  let network = false
  function cleanup() {
    try {
      if (network) {
        run("kind", ["delete", "cluster", "--name", name, "--kubeconfig", config])
        run("docker", ["network", "rm", name])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  process.once("exit", cleanup)
  process.once("SIGINT", () => process.exit(130))
  process.once("SIGTERM", () => process.exit(143))
  try {
    run("docker", ["image", "inspect", image, "--format", "{{.Id}}"])
    run("docker", ["network", "create", name])
    network = true
    run("kind", [
      "create",
      "cluster",
      "--name",
      name,
      "--kubeconfig",
      config,
      "--image",
      "kindest/node:v1.36.1",
      "--wait",
      "120s",
    ])
    const adapter = "registry.k8s.io/prometheus-adapter/prometheus-adapter:v0.12.0"
    const cached = run("docker", ["image", "ls", "--quiet", adapter]).trim()
    run("kind", ["load", "docker-image", "--name", name, image, ...(cached ? [adapter] : [])])
    fixtures({ run, dir, kubectl, create, install })
    await test({ kubectl, client, install: (file) => install(deploy(file)) })
  } catch (error) {
    if (network) {
      try {
        console.error(kubectl("get", "pods,hpa", "-o", "wide"))
        console.error(kubectl("get", "events", "--sort-by=.lastTimestamp"))
      } catch {
        // Control plane may not have started.
      }
    }
    throw error
  } finally {
    process.removeListener("exit", cleanup)
    cleanup()
  }
}

function fixtures({ run, dir, kubectl, create, install }) {
  const request = (key, out, dns, ...args) =>
    run("openssl", [
      "req",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      key,
      "-out",
      out,
      "-subj",
      `/CN=${dns}`,
      "-addext",
      ...args,
    ])
  const secret = (name, stringData) =>
    create(JSON.stringify({ apiVersion: "v1", kind: "Secret", metadata: { name }, stringData }))
  const password = random()
  secret("postgres", { password })
  secret("pi-agent-host", {
    TOKEN: random(),
    PEER_TOKEN: random(),
    POSTGRES_URL: `postgres://postgres:${password}@postgres:5432/postgres`,
  })
  request(
    "ca.key",
    "ca.crt",
    "kind-test-CA",
    "basicConstraints=critical,CA:TRUE",
    "-x509",
    "-days",
    "1",
  )
  const ca = readFileSync(join(dir, "ca.crt"))
  kubectl("create", "configmap", "pi-agent-host-ca", "--from-file=ca.crt")
  function issue(name, dns) {
    request("tls.key", "tls.csr", dns, `subjectAltName=DNS:${dns}`)
    run("openssl", [
      "x509",
      "-req",
      "-in",
      "tls.csr",
      "-out",
      "tls.crt",
      "-days",
      "1",
      "-copy_extensions",
      "copy",
      "-CA",
      "ca.crt",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
    ])
    kubectl(
      "create",
      "secret",
      "generic",
      `${name}-tls`,
      "--from-file=tls.key",
      "--from-file=tls.crt",
      "--from-file=ca.crt",
    )
  }
  issue("pi-agent-host", "pi-agent-host")
  issue("prometheus-adapter", "prometheus-adapter.default.svc")
  kubectl("create", "-f", deploy("prometheus-adapter.yaml"))
  kubectl(
    "create",
    "configmap",
    "test-client",
    `--from-file=${join(import.meta.dirname, "client.mjs")}`,
  )
  install(join(import.meta.dirname, "fixtures.yaml"))
  create(
    JSON.stringify({
      apiVersion: "apiregistration.k8s.io/v1",
      kind: "APIService",
      metadata: { name: "v1beta1.custom.metrics.k8s.io" },
      spec: {
        service: { name: "prometheus-adapter", namespace: "default" },
        group: "custom.metrics.k8s.io",
        version: "v1beta1",
        caBundle: ca.toString("base64"),
        groupPriorityMinimum: 100,
        versionPriority: 100,
      },
    }),
  )
  kubectl(
    "wait",
    "--for=condition=Ready",
    "pod/client",
    "pod/postgres",
    "pod/prometheus",
    "pod/prometheus-adapter",
    "--timeout=360s",
  )
  kubectl(
    "wait",
    "--for=condition=Available",
    "apiservice/v1beta1.custom.metrics.k8s.io",
    "--timeout=90s",
  )
}
