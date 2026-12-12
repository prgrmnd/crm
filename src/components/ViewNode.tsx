"use client";

import { useCallback } from "react";
import { createViewNodeElement, styleObject } from "@/lib/view-sanitizer.ts";

export { styleObject };

export function ViewNode({ node, model }: { node: any; model: any }) {
  const ref = useCallback(
    (element: any) => model.mount(node, element),
    [model, node],
  );
  return createViewNodeElement(node, model, ref, ViewNode);
}
