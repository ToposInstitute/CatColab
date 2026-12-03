# CatColab: Design documents

This folder contains mathematical design documents for CatColab,
written using [forester](https://sr.ht/~jonsterling/forester/).

## Building the forest

*The following instructions are adapted from the upstream [forest template](https://git.sr.ht/~jonsterling/forest-template).*

To build this forest, you need to have a working installation of the following software:

- LaTeX, preferably the _full_ [TeXLive distribution](https://tug.org/texlive/)

With Nix, run `nix develop .#math-docs` from the repository root for the pinned TeX Live environment.

To build the forest, run `./forester build`. To view the forest, run `./forester serve` and go to `http://localhost:8080/index.xml` in your web browser. Note that you will need python installed for `./forester server` (which calls `./serve.sh`) to work properly.
