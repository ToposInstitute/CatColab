# shell.nix
{ pkgs ? (builtins.getFlake "git+file://${toString ../.}").inputs.nixpkgs.legacyPackages.${builtins.currentSystem} }:

pkgs.mkShell {
  # Swap ‘git’ for whatever you actually need.
  buildInputs = [
    pkgs.texliveFull
    pkgs.fswatch
  ];
}
