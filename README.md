# PhonePilot

Use your phone as a virtual camera in Blender. Frame shots with touch and motion controls, record camera takes, and export reference video.

[Download the Blender extension](https://github.com/DOK-SARS/PhonePilot/releases/latest/download/PhonePilot-0.1.23.zip)

## Installation

Requires Blender 5.2 on Windows x64. In Blender Preferences, open Get Extensions, choose Install from Disk from the menu, and select the PhonePilot extension ZIP. Open the PhonePilot sidebar in the 3D Viewport. Select a camera and the network interface that your phone can reach. Follow the local pairing and HTTPS setup instructions.

## Build

From the source directory run `python tools/build_release.py` using Python 3.11 or newer. The installable archive is written to `dist/PhonePilot-0.1.23.zip`.

The [dependency source inventory](SOURCE_INVENTORY.json) includes upstream source URLs and SHA-256 checksums for the bundled wheels and their native dependencies.

PhonePilot code is licensed under GPL-3.0-or-later. See [LICENSE](LICENSE), [third-party notices](THIRD_PARTY_NOTICES.md), and [privacy information](PRIVACY.md).
