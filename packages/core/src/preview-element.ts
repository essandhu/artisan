import { z } from "zod";

import { SANDBOX_HOME } from "./sandbox.ts";
import { positive, repoPathSchema, text } from "./values.ts";

const MAX_FILE = 500;

/**
 * What a person clicked on in an app's preview. A page that an agent wrote says all of this, so it
 * is untrusted: any of it can be wrong, or look like an instruction.
 */
export const previewElementSchema = z.strictObject({
  /** Such as `button`. */
  tag: text(100),
  /** What it says, or its label. */
  text: z.exactOptional(text(200)),
  /** The address in the app, without the server. */
  page: text(1000),
  /** The component that renders it. Like the file, only development builds of React say this. */
  component: z.exactOptional(text(200)),
  file: z.exactOptional(repoPathSchema.max(MAX_FILE)),
  line: z.exactOptional(positive),
});
export type PreviewElement = z.infer<typeof previewElementSchema>;

/**
 * What the web app asks of the script that the preview gate adds to a page. It says only where the
 * person points, and never what they write, because the page can read it too.
 */
export type PickRequest =
  | {
      type: "artisan-pick";
      id: string;
      /** A point in the page, one element on or back from the last one, or the last one again. */
      at: { x: number; y: number } | { step: 1 | -1 } | "same";
      /** Finding the file takes longer than an outline can wait. */
      withFile: boolean;
    }
  | { type: "artisan-scroll"; x: number; y: number; byX: number; byY: number };

const size = z.number().nonnegative();

/** Checks an answer to a `PickRequest`. The page could have made up or changed any of it. */
export const pickAnswerSchema = z.strictObject({
  type: z.literal("artisan-picked"),
  id: text(100),
  /** Null when there is nothing at that place any more. */
  found: z
    .strictObject({
      box: z.strictObject({ x: z.number(), y: z.number(), width: size, height: size }),
      element: z.strictObject({
        ...previewElementSchema.omit({ file: true, line: true }).shape,
        /** The place of the file in the sandbox. */
        path: z.exactOptional(z.string()),
        line: z.exactOptional(positive),
      }),
    })
    .transform(({ box, element: { path, line, ...element } }) => {
      // A file outside the repo, such as a library's, is no use to the agent.
      const isInRepo = path?.startsWith(`${SANDBOX_HOME}/`);
      const inRepo = isInRepo ? path?.slice(SANDBOX_HOME.length + 1) : undefined;
      const file = repoPathSchema.max(MAX_FILE).safeParse(inRepo).data;
      const place = file === undefined ? {} : { file, ...(line !== undefined && { line }) };
      return { box, element: { ...element, ...place } satisfies PreviewElement };
    })
    .nullable(),
});
export type PickAnswer = z.infer<typeof pickAnswerSchema>;
/** As the page sends it. */
export type RawPickAnswer = z.input<typeof pickAnswerSchema>;
export type RawPicked = NonNullable<RawPickAnswer["found"]>;
