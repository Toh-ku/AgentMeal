import { memo } from "react";
import { Streamdown, type StreamdownProps } from "streamdown";

const MARKDOWN_COMPONENTS: NonNullable<StreamdownProps["components"]> = {
  h1: ({ children }) => (
    <h1 className="mt-5 mb-2 text-[19px] font-semibold tracking-[-0.02em] text-ink first:mt-0">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-4 mb-1.5 text-[16.5px] font-semibold tracking-[-0.015em] text-ink first:mt-0">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-3.5 mb-1 text-[15.5px] font-semibold text-ink first:mt-0">
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-3 mb-1 text-[15px] font-semibold text-ink first:mt-0">
      {children}
    </h4>
  ),
  h5: ({ children }) => (
    <h5 className="mt-2.5 mb-1 text-[14.5px] font-semibold text-ink-2 first:mt-0">
      {children}
    </h5>
  ),
  h6: ({ children }) => (
    <h6 className="mt-2.5 mb-1 text-[14px] font-medium text-ink-2 first:mt-0">
      {children}
    </h6>
  ),
  p: ({ children }) => (
    <p className="my-2.5 text-[15.5px] leading-[1.72] text-ink first:mt-0 last:mb-0">
      {children}
    </p>
  ),
  ul: ({ children }) => (
    <ul className="my-2.5 list-disc space-y-1.5 pl-5 text-[15.5px] leading-[1.72] text-ink marker:text-ink-3 [&_ol]:my-1 [&_ul]:my-1">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2.5 list-decimal space-y-1.5 pl-5 text-[15.5px] leading-[1.72] text-ink marker:font-medium marker:text-ink-2 [&_ol]:my-1 [&_ul]:my-1">
      {children}
    </ol>
  ),
  li: ({ children }) => <li className="pl-0.5">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-3 rounded-r-xl border-l-[3px] border-accent/50 bg-subtle px-3.5 py-2.5 text-[14.5px] leading-[1.65] text-ink-2 [&>p]:my-1">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-4 border-0 border-t border-line" />,
  strong: ({ children }) => (
    <strong className="font-semibold text-ink">{children}</strong>
  ),
  em: ({ children }) => <em className="italic text-ink">{children}</em>,
  del: ({ children }) => (
    <del className="text-ink-3 line-through">{children}</del>
  ),
  code: ({ children, className }) => {
    const isBlock = Boolean(className?.includes("language-"));
    if (isBlock) {
      return (
        <code className="block font-mono text-[13px] leading-[1.6] text-ink">
          {children}
        </code>
      );
    }
    return (
      <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[0.875em] text-ink">
        {children}
      </code>
    );
  },
  pre: ({ children }) => (
    <pre className="my-3 overflow-x-auto rounded-xl border border-line bg-subtle px-3.5 py-3 font-mono text-[13px] leading-[1.6] text-ink">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="my-3.5 overflow-x-auto rounded-xl border border-line">
      <table className="w-full border-collapse text-left text-[13.5px]">
        {children}
      </table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="bg-subtle text-ink">{children}</thead>
  ),
  tbody: ({ children }) => (
    <tbody className="divide-y divide-line bg-canvas">{children}</tbody>
  ),
  tr: ({ children }) => <tr>{children}</tr>,
  th: ({ children }) => (
    <th className="border-b border-line px-3.5 py-2.5 font-semibold text-ink">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="px-3.5 py-2.5 text-ink-2">{children}</td>
  ),
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="font-medium text-accent underline decoration-accent/40 underline-offset-2 transition-colors hover:decoration-accent"
    >
      {children}
    </a>
  ),
};

const STREAMDOWN_CONTROLS: NonNullable<StreamdownProps["controls"]> = {
  table: false,
  code: {
    copy: true,
    download: false,
  },
  mermaid: false,
  image: false,
};

export interface MarkdownMessageProps {
  content: string;
  isStreaming?: boolean;
}

export const MarkdownMessage = memo(function MarkdownMessage({
  content,
  isStreaming = false,
}: MarkdownMessageProps) {
  return (
    <div className="agentmeal-markdown min-w-0 break-words">
      <Streamdown
        mode={isStreaming ? "streaming" : "static"}
        isAnimating={isStreaming}
        parseIncompleteMarkdown={isStreaming}
        controls={STREAMDOWN_CONTROLS}
        components={MARKDOWN_COMPONENTS}
      >
        {content}
      </Streamdown>
    </div>
  );
});
