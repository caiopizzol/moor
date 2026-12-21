const DOCKER_HUB_HOST = "docker.io";
const DOCKER_HUB_SERVER_ADDRESS = "https://index.docker.io/v1/";

export type ParsedImageRef = {
  registryHost: string;

  serverAddress: string;

  fromImage: string;

  tag: string | null;
};

export function parseImageRef(ref: string): ParsedImageRef {
  if (!ref) throw new Error("invalid image reference: empty");

  let digest: string | null = null;
  let withoutDigest = ref;
  const atIndex = ref.indexOf("@");
  if (atIndex !== -1) {
    digest = ref.slice(atIndex);
    if (digest === "@") {
      throw new Error(`invalid image reference: empty digest in "${ref}"`);
    }
    withoutDigest = ref.slice(0, atIndex);
    if (!withoutDigest) {
      throw new Error(`invalid image reference: missing image name in "${ref}"`);
    }
  }

  let registryHost: string;
  let remainder: string;
  const slashIdx = withoutDigest.indexOf("/");
  if (slashIdx !== -1) {
    const head = withoutDigest.slice(0, slashIdx);
    if (head.includes(".") || head.includes(":") || head === "localhost") {
      registryHost = head;
      remainder = withoutDigest.slice(slashIdx + 1);
    } else {
      registryHost = DOCKER_HUB_HOST;
      remainder = withoutDigest;
    }
  } else {
    registryHost = DOCKER_HUB_HOST;
    remainder = withoutDigest;
  }

  if (!remainder) {
    throw new Error(`invalid image reference: missing image name in "${ref}"`);
  }

  let imageName = remainder;
  let tag: string | null = null;
  const colonIdx = remainder.lastIndexOf(":");
  if (colonIdx !== -1) {
    const candidateTag = remainder.slice(colonIdx + 1);
    if (!candidateTag) {
      throw new Error(`invalid image reference: empty tag in "${ref}"`);
    }

    if (!candidateTag.includes("/")) {
      imageName = remainder.slice(0, colonIdx);
      tag = candidateTag;
    }
  }

  if (!imageName) {
    throw new Error(`invalid image reference: missing image name in "${ref}"`);
  }

  const isDockerHub = registryHost === DOCKER_HUB_HOST;
  const fromImage = digest
    ? isDockerHub
      ? `${imageName}${digest}`
      : `${registryHost}/${imageName}${digest}`
    : isDockerHub
      ? imageName
      : `${registryHost}/${imageName}`;

  const outputTag = digest ? null : (tag ?? "latest");
  const serverAddress = isDockerHub ? DOCKER_HUB_SERVER_ADDRESS : registryHost;

  return { registryHost, serverAddress, fromImage, tag: outputTag };
}
