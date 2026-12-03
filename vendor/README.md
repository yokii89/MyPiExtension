# Local SDK snapshot

`pidesk-view-sdk-0.6.0.tgz` and `pidesk-view-sdk-0.7.0.tgz` are MIT-licensed development snapshots of `@pidesk/view-sdk`, built from the adjacent PiDesk checkout at `D:/Pi-Software/pidesk/packages/view-sdk`. Each package includes its license and the public repository attribution.

The workspace now uses the published `@pidesk/view-sdk` `^0.7.0` dependency. These local archives are retained as development snapshots; workspace installs no longer depend on them. Older PiDesk Hosts show an upgrade message.

To rebuild after changing the SDK source:

```bash
pnpm --dir /path/to/pidesk build:view-sdk
pnpm --dir /path/to/pidesk/packages/view-sdk pack --pack-destination /path/to/MyPiExtension/vendor
```

Regenerate the repository lockfiles after replacing the archive. Once the same SDK version is published, the consumer can return to a registry dependency. This snapshot does not include Electron or the PiDesk renderer.
