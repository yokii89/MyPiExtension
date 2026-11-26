# Local SDK snapshot

`pidesk-view-sdk-0.6.0.tgz` is an MIT-licensed development snapshot of `@pidesk/view-sdk`, built from the adjacent PiDesk checkout at `D:/Pi-Software/pidesk/packages/view-sdk`. The package includes its license and the public repository attribution.

The Subagents workspace requires the new `view-agent-workspace` Host capability and the corresponding public types. Version 0.6.0 has not been published by this change. Keeping the SDK snapshot in this repository makes installs reproducible without an absolute local dependency or an unpublished registry version. Older PiDesk Hosts show an upgrade message.

To rebuild after changing the SDK source:

```bash
pnpm --dir /path/to/pidesk build:view-sdk
pnpm --dir /path/to/pidesk/packages/view-sdk pack --pack-destination /path/to/MyPiExtension/vendor
```

Regenerate the repository lockfiles after replacing the archive. Once the same SDK version is published, the consumer can return to a registry dependency. This snapshot does not include Electron or the PiDesk renderer.
