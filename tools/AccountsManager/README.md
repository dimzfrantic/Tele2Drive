# Tele2Drive Accounts Manager

Portable Windows companion application for managing multiple Tele2Drive accounts.

## Features

- Manage multiple Tele2Drive account profiles.
- Launch and stop account instances.
- Use separate user-data directories.
- Create Windows startup shortcuts.
- Run from a portable executable without installation.

## Requirements

- Windows
- Tele2Drive Public
- .NET Framework 4.x

## Build from source

Run `build.cmd` from Windows.

The script uses the .NET Framework C# compiler:

`%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`

Build output: `Tele2DriveAccountsManager.exe`

## Data storage

Installed account configuration is stored under Windows AppData.

Portable account data is stored in `Tele2Drive-dados` beside the portable executable.

## Compatibility

Designed for Tele2Drive Public on Windows.

## License

See the parent Tele2Drive repository license. Obtain maintainer approval before redistribution.
