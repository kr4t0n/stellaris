/** The one version of `@cursor/sdk` the adapter runs, whose types and answers it was written to. */
export const SDK_VERSION = "1.7.0";

/** A package as npm's lockfile pins it: its version, its tarball's hash, and what it asks for. */
export interface LockedPackage {
  readonly version: string;
  readonly integrity: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly os?: readonly string[];
  readonly cpu?: readonly string[];
  readonly optional?: true;
}

/**
 * Every package an install of the SDK takes, at the versions and hashes `pnpm-lock.yaml` pins for
 * the tests. A new version of the SDK changes them all together, which a test holds to that file.
 */
export const SDK_PACKAGES: Readonly<Record<string, LockedPackage>> = {
  "@cursor/sdk": {
    version: SDK_VERSION,
    integrity:
      "sha512-Okn8tzugWVbHpGp3FQSr/uQ2UInG7GN/aZeACIttKdYHUutRRCKxPH+Jqn45OuZWOYkibN448ycFibzuQRa8Dw==",
    dependencies: { "@statsig/js-client": "3.31.0" },
    optionalDependencies: {
      "@cursor/sdk-darwin-arm64": SDK_VERSION,
      "@cursor/sdk-darwin-x64": SDK_VERSION,
      "@cursor/sdk-linux-arm64": SDK_VERSION,
      "@cursor/sdk-linux-x64": SDK_VERSION,
      "@cursor/sdk-win32-x64": SDK_VERSION,
    },
    peerDependencies: { zod: "^3.25.0 || ^4.0.0" },
  },
  "@cursor/sdk-darwin-arm64": {
    version: SDK_VERSION,
    integrity:
      "sha512-LNPveqfN+F+kti1qEkMAY2hpnWRSjEPDnocV+EZl5ItM6ZpYgMNGnJFvuTENzjg/OhSKmn3GIQMptz6danwZHw==",
    os: ["darwin"],
    cpu: ["arm64"],
    optional: true,
  },
  "@cursor/sdk-darwin-x64": {
    version: SDK_VERSION,
    integrity:
      "sha512-3dGn/gh3tnE/NGnuv1jvqmUWONXdC+Rn/cMAmAP7rTXJkWK42Duh+KZC91Vw9m+LQtHb4+HURJGzZrgdnFm6uA==",
    os: ["darwin"],
    cpu: ["x64"],
    optional: true,
  },
  "@cursor/sdk-linux-arm64": {
    version: SDK_VERSION,
    integrity:
      "sha512-iSNMTlUNm/Ibh82WA8bpYMHgFqJ36ZGLhgmYkiwUzort6IOn0oMOljvwyyh7zoQVOtcogqe+PZZQdZz0zvWZNQ==",
    os: ["linux"],
    cpu: ["arm64"],
    optional: true,
  },
  "@cursor/sdk-linux-x64": {
    version: SDK_VERSION,
    integrity:
      "sha512-zEVKicGNLAEDbeAKXMbX8NFOzQHaxEHLQkCuIe8oq49rh6AeAZNCfMqGcbaEqzI51Z4suPDVLGV4B2UHn2k7pw==",
    os: ["linux"],
    cpu: ["x64"],
    optional: true,
  },
  "@cursor/sdk-win32-x64": {
    version: SDK_VERSION,
    integrity:
      "sha512-U78RlHlKYe0fqXnAav0G33tgKrw+SNb4bbRJYOMXy62wHB76m4d6tQjFrceZAwYd62ESNXFNLNy2lRpKpCgavQ==",
    os: ["win32"],
    cpu: ["x64"],
    optional: true,
  },
  "@statsig/client-core": {
    version: "3.31.0",
    integrity:
      "sha512-SuxQD6TmVszPG7FoMKwTk/uyBuVFk7XnxI3T/E0uyb7PL7GNjONtfsoh+NqBBVUJVse0CUeSFfgJPoZy1ZOslQ==",
  },
  "@statsig/js-client": {
    version: "3.31.0",
    integrity:
      "sha512-LFa5E0LjT6sTfZv3sNGoyRLSZ1078+agdgOA+Vm1ecjG+KbSOfBLTW7hMwimrJ29slRwbYDzbtKaPJo/R37N2g==",
    dependencies: { "@statsig/client-core": "3.31.0" },
  },
  zod: {
    version: "4.6.7",
    integrity:
      "sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg==",
  },
};
