# Delivery: rules

The detail behind these, and the incidents that shaped them, are in [internals/delivery.md](../internals/delivery.md).

## Rules

- Images build from the repository root. The runner's image builds on its target platform, since the Agent SDK's Claude Code binary is a per-platform package. An image added to `publish.yml`'s build matrix needs its name in the merge matrix too. Its builds take no layer cache, since no tag exists until every build job ends: no step of ours goes after the push in a build job but the digest's hand-over ([the rule](../internals/delivery.md#publishyml-builds-with-no-layer-cache-so-the-tags-wait-only-for-the-pushes)).
- The npm packages bundle the workspace with esbuild, and every other import becomes a dependency at its pinned version; one that no workspace package declares fails the pack.
- The npm runner carries Grok Build's session process, `child.js`, as a file beside its own, and nothing published holds a `@cursor` package; both smoke tests check the two and start that process.
- The Helm chart runs one server replica with `Recreate`, since the server is the only writer, and runners as a StatefulSet, or one per entry of `runner.pools`, whose fields go over `runner`'s in `stellaris.runner.sets`; `stellaris.validate` refuses what the first start could not create.
