/// <reference types="vite/client" />

declare module "*.mdx" {
    import type { Component } from "solid-js";

    const MDXComponent: Component;
    export default MDXComponent;
}
