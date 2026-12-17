import type { Root } from "mdast"
import { memo } from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import rehypeHighlight from "rehype-highlight"
import styled from "styled-components"
import { visit } from "unist-util-visit"
import "./codeblock-parser.css"

export const CODE_BLOCK_BG_COLOR = "var(--vscode-editor-background, --vscode-sideBar-background, rgb(30 30 30))"

export const TERMINAL_CODE_BLOCK_BG_COLOR = "var(--vscode-editor-background, --vscode-sideBar-background, rgb(30 30 30))"

// Theme-aware background colors for expanded/collapsed states
export const CHAT_ROW_EXPANDED_BG_COLOR = "var(--vscode-editor-background)"
export const CHAT_ROW_COLLAPSED_BG_COLOR = "var(--vscode-sideBar-background)"

/*
overflowX: auto + inner div with padding results in an issue where the top/left/bottom padding renders but the right padding inside does not count as overflow as the width of the element is not exceeded. Once the inner div is outside the boundaries of the parent it counts as overflow.
https://stackoverflow.com/questions/60778406/why-is-padding-right-clipped-with-overflowscroll/77292459#77292459
this fixes the issue of right padding clipped off 
"ideal" size in a given axis when given infinite available space--allows the syntax highlighter to grow to largest possible width including its padding
minWidth: "max-content",
*/

interface CodeBlockProps {
    source?: string
    forceWrap?: boolean
}

const codeSurface = `var(--code-block-surface, ${CODE_BLOCK_BG_COLOR})`

const StyledMarkdown = styled.div<{ $forceWrap: boolean }>`
	${({ $forceWrap }) =>
        $forceWrap &&
        `
    pre, code {
      white-space: pre-wrap;
      word-break: break-word;
      overflow-wrap: anywhere;
    }
  `}

	pre {
		background-color: ${codeSurface};
		border-radius: 5px;
		margin: 0;
		min-width: ${({ $forceWrap }) => ($forceWrap ? "auto" : "max-content")};
		padding: var(--code-block-padding, 10px);
	}

	pre > code {
		.hljs-deletion {
			background-color: var(--vscode-diffEditor-removedTextBackground);
			display: inline-block;
			width: 100%;
		}
		.hljs-addition {
			background-color: var(--vscode-diffEditor-insertedTextBackground);
			display: inline-block;
			width: 100%;
		}
	}

	code {
		span.line:empty {
			display: none;
		}
		word-wrap: break-word;
		border-radius: 5px;
		background-color: ${codeSurface};
		font-size: var(--vscode-editor-font-size, var(--vscode-font-size, 12px));
		font-family: var(--vscode-editor-font-family);
	}

	code:not(pre > code) {
		font-family: var(--vscode-editor-font-family);
		color: #f78383;
	}

	background-color: ${codeSurface};
	font-family:
		var(--vscode-font-family),
		system-ui,
		-apple-system,
		BlinkMacSystemFont,
		"Segoe UI",
		Roboto,
		Oxygen,
		Ubuntu,
		Cantarell,
		"Open Sans",
		"Helvetica Neue",
		sans-serif;
	font-size: var(--vscode-editor-font-size, var(--vscode-font-size, 12px));
	color: var(--vscode-editor-foreground, #fff);

	p,
	li,
	ol,
	ul {
		line-height: 1.5;
	}
`

const StyledPre = styled.pre<{ theme: any }>`
	& .hljs {
		color: var(--vscode-editor-foreground, #fff);
	}

	${(props) =>
        Object.keys(props.theme)
            .map((key, _index) => {
                return `
      & ${key} {
        color: ${props.theme[key]};
      }
    `
            })
            .join("")}
`

function remarkCodeLanguage() {
    return (tree: Root) => {
        visit(tree, "code", (node) => {
            if (!node.lang) {
                node.lang = "javascript"
            } else if (node.lang.includes(".")) {
                node.lang = node.lang.split(".").at(-1)
            }
        })
    }
}

const codeBlockComponents: Components = {
    pre: ({ node: _node, ...props }) => <StyledPre {...props} />,
}
const remarkPlugins = [remarkCodeLanguage]
const rehypePlugins = [rehypeHighlight]

// A virtual row must commit its real body before the list measures it. Rendering
// through an effect first commits an empty block and then changes the row height.
const CodeBlock = memo(({ source, forceWrap = false }: CodeBlockProps) => {
    return (
        <div
            style={{
                overflowY: forceWrap ? "visible" : "auto",
                maxHeight: forceWrap ? "none" : "100%",
                backgroundColor: codeSurface,
            }}>
            <StyledMarkdown $forceWrap={forceWrap} className="ph-no-capture markdown">
                <ReactMarkdown components={codeBlockComponents} rehypePlugins={rehypePlugins} remarkPlugins={remarkPlugins}>
                    {source || ""}
                </ReactMarkdown>
            </StyledMarkdown>
        </div>
    )
})

export default CodeBlock
