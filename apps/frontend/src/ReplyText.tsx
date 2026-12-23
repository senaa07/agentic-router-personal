import { memo, useRef, useState, type ComponentProps } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { httpsUrl } from "./MarketplaceParts";

export function CopyButton({ text, label, className }: { text: () => string; label: string; className?: string }) {
    const [copied, setCopied] = useState(false);
    return (
        <button
            type="button"
            aria-label={copied ? "Copied" : label}
            title={label}
            onClick={() =>
                navigator.clipboard.writeText(text()).then(
                    () => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                    },
                    (e) => toast.error(`Couldn't copy: ${e instanceof Error ? e.message : e}`),
                )
            }
            className={cn("rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none", className)}
        >
            {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        </button>
    );
}

function Code({ node: _, ...props }: ComponentProps<"pre"> & { node?: unknown }) {
    const ref = useRef<HTMLPreElement>(null);
    return (
        <div className="group/code relative">
            <pre ref={ref} {...props} />
            <CopyButton label="Copy code" text={() => ref.current?.innerText ?? ""} className="absolute top-1.5 right-1.5 bg-background opacity-0 group-hover/code:opacity-100 focus-visible:opacity-100" />
        </div>
    );
}

const plugins = [remarkGfm];
// An image is never loaded: its address could carry data out of an injected answer. It is a link to click instead
function Picture({ src, alt }: ComponentProps<"img">) {
    const url = typeof src === "string" ? httpsUrl(src) : null;
    const label = `Image: ${alt || "no description"}`;
    return url ? (
        <a href={url} title={url} target="_blank" rel="noopener noreferrer">
            {label}
        </a>
    ) : (
        <span className="text-muted-foreground">{label}</span>
    );
}

const components = { pre: Code, img: Picture };

// Drawn again only when its text changes: Markdown is the slow part of a long chat
export const ReplyText = memo(function ReplyText({ text }: { text: string }) {
    return (
        // data-reply: where "Ask about this" selections are allowed
        <div data-reply className="prose prose-sm max-w-none break-words dark:prose-invert prose-code:before:content-none prose-code:after:content-none">
            <Markdown remarkPlugins={plugins} components={components}>
                {text}
            </Markdown>
        </div>
    );
});
