import { HeroUIProvider } from "@heroui/react"
import { DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import { type ApiConfiguration, bedrockModels } from "@shared/api"
import type { UiAsk, UiMessage, UiSayTool } from "@shared/ExtensionMessage"
import { withChecklistTiming } from "@shared/focus-chain-utils"
import type { HistoryItem } from "@shared/HistoryItem"
import { ApiProfilesResponse } from "@shared/proto/dline/profile"
import { SpeechProfilesResponse } from "@shared/proto/dline/speech"
import {
    GetTaskRateMetricsResponse,
    MutateInputQueueResponse,
    TaskRateMetricsResolution,
    TaskRateUsageQuality,
} from "@shared/proto/dline/task"
import { taskServiceTierOverrideFromFields } from "@shared/task-provider-overrides"
import type { Decorator, Meta, StoryObj } from "@storybook/react-vite"
import { useEffect, useMemo, useState } from "react"
import { expect, spyOn, userEvent, waitFor, within } from "storybook/test"
import { ChatGrouping } from "@/components/chat/chat-view/hooks/useGroupedChatRows"
import { type ChatStoryStateOverrides, createChatStoryState } from "@/config/storybook/chatStoryFixtures"
import { useLayoutTrajectory } from "@/config/storybook/layoutTrajectory"
import { layoutWorkspaces } from "@/config/storybook/layoutWorkspaces"
import { groupLayoutRows, sampleImage, toolCardTranscript } from "@/config/storybook/toolCardSamples"
import { mockActivities, previewCommand } from "@/config/storybook/toolPreview"
import { ExtensionStateContext, type ExtensionStateContextType, useExtensionState } from "@/context/ExtensionStateContext"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import {
    FileServiceClient,
    SpeechServiceClient,
    StateServiceClient,
    TaskServiceClient,
    UiServiceClient,
} from "@/services/grpc-client"
import { useTaskActivities } from "./components/chat/activity/useTaskActivities"
import ChatView from "./components/chat/ChatView"
import OnboardingView from "./components/onboarding/OnboardingView"

const MockApp = () => {
    const { showWelcome, showAnnouncement } = useExtensionState()

    return (
        <HeroUIProvider>
            {showWelcome ? (
                <div className="mx-auto h-screen w-full max-w-[700px] overflow-hidden">
                    <OnboardingView />
                </div>
            ) : (
                <ChatView
                    hideAnnouncement={() => {}}
                    isHidden={false}
                    showAnnouncement={showAnnouncement}
                    showHistoryView={() => {}}
                />
            )}
        </HeroUIProvider>
    )
}

const ExtensionStateProviderMock = ExtensionStateContext.Provider

const meta: Meta<typeof MockApp> = {
    title: "Views/Chat",
    component: MockApp,
    parameters: {
        layout: "fullscreen",
        docs: {
            description: {
                component: `
The ChatView component is the main interface for interacting with Cline. It provides a comprehensive chat experience with AI assistance, task management, and various tools.

**Key Features:**
- **Task Management**: Create, resume, and manage AI-assisted tasks
- **Message History**: View conversation history with rich formatting
- **File & Image Support**: Attach files and images to messages
- **Tool Integration**: Execute commands, browse files, and use various tools
- **Auto-approval**: Configure automatic approval for certain actions
- **Streaming Responses**: Real-time AI response streaming
- **Context Management**: Intelligent conversation context handling
- **Plan/Act Modes**: Separate planning and execution phases
- **MCP Integration**: Model Context Protocol server support
- **Browser Automation**: Automated browser interactions
- **Checkpoint System**: Save and restore conversation states

**Use Cases:**
- Software development assistance
- Code review and refactoring
- File system operations
- Web browsing and research
- Task automation
- Learning and exploration

**Note**: In Storybook, some features like file operations, command execution, and API calls are mocked for demonstration purposes.
		`,
            },
        },
    },
    decorators: [
        (Story) => (
            <div className="flex h-screen w-full flex-col overflow-hidden">
                <Story />
            </div>
        ),
    ],
}

export default meta
type Story = StoryObj<typeof MockApp>

// Mock data factories
const createApiConfig = (overrides: Partial<ApiConfiguration> = {}): ApiConfiguration => ({
    actModeProfile: "mock-profile",
    planModeProfile: "mock-profile",
    ...overrides,
})

const mockApiConfiguration = createApiConfig()
const mockApiConfigurationPlan = createApiConfig({
    planModeProfile: "anthropic",
})

const createHistoryItem = (id: string, hoursAgo: number, task: string, metrics: Partial<HistoryItem> = {}): HistoryItem => ({
    id,
    ulid: "01HZZZ1A1B2C3D4E5F6G7H8J9K",
    ts: Date.now() - hoursAgo * 3600000,
    task,
    tokensIn: 2500,
    tokensOut: 1200,
    cacheWrites: 350,
    cacheReads: 180,
    totalCost: 0.085,
    size: 123456,
    ...metrics,
})

const mockTaskHistory: HistoryItem[] = [
    createHistoryItem("task-1", 1, "Create a React component for displaying user profiles"),
    createHistoryItem("task-2", 2, "Debug the authentication flow in the login system", {
        tokensIn: 3200,
        tokensOut: 1800,
        cacheWrites: 450,
        cacheReads: 220,
        totalCost: 0.125,
        size: 1234567,
    }),
    createHistoryItem("task-3", 24, "Optimize database queries for better performance", {
        tokensIn: 4500,
        tokensOut: 2400,
        cacheWrites: 680,
        cacheReads: 340,
        totalCost: 0.185,
        size: 12345678,
    }),
]

const createMessage = (
    minutesAgo: number,
    type: UiMessage["type"],
    say: UiMessage["say"],
    text: string,
    overrides: Partial<UiMessage> = {},
): UiMessage => ({
    ts: Date.now() - minutesAgo * 60000,
    type,
    say,
    text,
    ...overrides,
})

const createSayToolMessage = (minutesAgo: number, sayTool: UiSayTool, overrides: Partial<UiMessage> = {}): UiMessage => ({
    ts: Date.now() - minutesAgo * 60000,
    type: "say",
    say: "tool",
    text: JSON.stringify({
        operationIsLocatedInWorkspace: true,
        ...sayTool,
    }),
    ...overrides,
})

type ApiRequestMetrics = Partial<{
    tokensIn: number
    tokensOut: number
    cacheWrites: number
    cacheReads: number
    size: number
    cost: number
    partial: boolean
}>

const createApiReqMessage = (minutesAgo: number, request: string, metrics: ApiRequestMetrics = {}) =>
    createMessage(
        minutesAgo,
        "say",
        "api_req_started",
        JSON.stringify({
            request,
            tokensIn: 19500,
            tokensOut: 4220,
            cacheWrites: 120,
            cacheReads: 60,
            size: 12345,
            cost: 0.025,
            ...metrics,
        }),
    )

const mockActiveMessages: UiMessage[] = [
    createMessage(5, "say", "task", "Help me create a responsive navigation component for a React application"),
    createApiReqMessage(4.9, "Initial analysis request"),
    createMessage(
        4.7,
        "say",
        "text",
        "I'll help you create a responsive navigation component for your React application. Let me start by examining your current project structure and then create a modern, accessible navigation component.",
    ),
    createMessage(4.3, "say", "tool", JSON.stringify({ tool: "listFilesTopLevel", path: "src/components" })),
    createApiReqMessage(4.2, "Component creation request", { tokensIn: 12020, tokensOut: 6180, cost: 0.042 }),
    createMessage(
        4,
        "say",
        "text",
        "Based on your project structure, I'll create a responsive navigation component with the following features:\n\n- Mobile-first responsive design\n- Accessible keyboard navigation\n- Smooth animations\n- Support for nested menu items\n- Dark/light theme support",
    ),
    createMessage(
        3.7,
        "say",
        "tool",
        JSON.stringify({
            tool: "newFileCreated",
            path: "src/components/Navigation/Navigation.tsx",
            content: "// Navigation component code...",
        }),
    ),
    createApiReqMessage(3.5, "Final response request", { tokensIn: 41550, tokensOut: 3320, cost: 0.018 }),
    createMessage(
        3.3,
        "say",
        "text",
        "I've created a responsive navigation component with TypeScript support. The component includes:\n\n✅ Mobile-first responsive design\n✅ Accessible ARIA attributes\n✅ Toggle functionality for mobile\n✅ TypeScript interfaces for type safety\n✅ Theme support\n\nWould you like me to also create the CSS styles for this component?",
    ),
]

const mockStreamingMessages: UiMessage[] = [
    ...mockActiveMessages,
    createMessage(
        0.17,
        "say",
        "text",
        "Now I'll create the CSS styles for the navigation component. This will include responsive breakpoints, smooth animations, and accessibility features...",
        { partial: true },
    ),
]

// Reusable state and decorator factories
const DEFAULT_STORY_STATE: ChatStoryStateOverrides = {
    useAutoCondense: true,
    version: "0.0.1-stories",
    welcomeViewCompleted: true,
    showWelcome: false,
    clineMessages: mockActiveMessages,
    taskHistory: mockTaskHistory,
    apiConfiguration: mockApiConfiguration,
    onboardingModels: undefined,
    openRouterModels: bedrockModels,
    showAnnouncement: false,
    backgroundEditEnabled: false,
}

const createMockState = (
    baseState: ExtensionStateContextType,
    overrides: ChatStoryStateOverrides = {},
): ExtensionStateContextType => createChatStoryState(baseState, { ...DEFAULT_STORY_STATE, ...overrides })

const createStoryDecorator =
    (stateOverrides: ChatStoryStateOverrides = {}): Decorator =>
    (Story) => {
        const baseState = useExtensionState()
        const mockState = useMemo(() => createMockState(baseState, stateOverrides), [baseState, stateOverrides])
        return (
            <ExtensionStateProviderMock value={mockState}>
                <Story />
            </ExtensionStateProviderMock>
        )
    }

export const Welcome: Story = {
    decorators: [createStoryDecorator({ activeTask: false, welcomeViewCompleted: false, showWelcome: true, clineMessages: [] })],
    parameters: {
        docs: {
            description: {
                story: "The welcome screen shown to new users or when no task is active. Displays quick start options and recent task history.",
            },
        },
    },
    args: {},
    // More on component testing: https://storybook.js.org/docs/writing-tests/interaction-testing
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        // Button has vscode-button element name
        const getStartedButton = canvas.getByText("Get Started for Free")
        const byokButton = canvas.getByText("Use your own API key")
        await expect(getStartedButton).toBeInTheDocument()
        await expect(byokButton).toBeInTheDocument()
        await userEvent.click(byokButton)
        await expect(getStartedButton).toBeInTheDocument()
        await expect(byokButton).not.toBeInTheDocument()
    },
}

export const Onboarding: Story = {
    decorators: [
        createStoryDecorator({
            activeTask: false,
            welcomeViewCompleted: false,
            showWelcome: true,
            clineMessages: [],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "The onboarding flow shown to new users, allowing them to select their preferred AI models and configure initial settings.",
            },
        },
    },
    // More on component testing: https://storybook.js.org/docs/writing-tests/interaction-testing
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)

        // Step 0: User type selection should be visible
        const title = canvas.getByText("How will you use Dline?")
        await expect(title).toBeInTheDocument()
        const freeUserOption = canvas.getByText("Absolutely Free")
        const powerUserOption = canvas.getByText("Frontier Model")
        await expect(freeUserOption).toBeInTheDocument()
        await expect(powerUserOption).toBeInTheDocument()

        // Select "Free User" option
        await userEvent.click(freeUserOption)

        // Verify the next button appears
        const nextButton = canvas.getByText("Continue")
        await expect(nextButton).toBeInTheDocument()

        // Click next to go to model selection
        await userEvent.click(nextButton)

        // Step 1: Model selection should be visible
        // Check for model group headers
        const otherOptionsHeader = canvas.getByText("Select a free model")

        // At least one should be visible
        await expect(otherOptionsHeader).toBeInTheDocument()

        // Test search functionality
        const searchInput = canvas.getByPlaceholderText("Search model...")
        await expect(searchInput).toBeInTheDocument()

        // Type in search box
        await userEvent.type(searchInput, "claude")

        // Verify search term is in the input
        await expect(searchInput).toHaveValue("claude")

        // Clear search
        await userEvent.clear(searchInput)

        // Verify sign in button appears after model selection
        const signInButton = canvas.getByText("Create my Account")
        await expect(signInButton).toBeInTheDocument()

        // Test back navigation
        const backButton = canvas.getByText("Back")
        await expect(backButton).toBeInTheDocument()
        await userEvent.click(backButton)

        // Should be back to user type selection
        await expect(canvas.getByText("How will you use Dline?")).toBeInTheDocument()

        // Test power user flow
        await userEvent.click(powerUserOption)

        const continueButton = canvas.getByText("Continue")
        await userEvent.click(continueButton)

        // Should see model selection again
        await expect(canvas.getByPlaceholderText("Search model...")).toBeInTheDocument()
        await userEvent.click(canvas.getByText("Back"))
    },
}

export const EmptyState: Story = {
    decorators: [
        createStoryDecorator({ activeTask: false, clineMessages: [], taskHistory: [], isNewUser: true, showAnnouncement: true }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows the empty state for first-time users with no conversation history or active tasks.",
            },
        },
    },
}

const checkChatWidth: NonNullable<Story["play"]> = async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const surface = canvasElement.getBoundingClientRect()
    const footer = canvas.getByRole("contentinfo").getBoundingClientRect()
    const input = canvas.getByTestId("chat-input")
    await expect(input).toBeVisible()
    await expect(footer.width).toBeCloseTo(Math.max(250, Math.min(surface.width, 768)))
    await expect(footer.left - surface.left).toBeCloseTo(Math.max(0, (surface.width - footer.width) / 2))
    const editor = input.getBoundingClientRect()
    await expect(editor.left).toBeGreaterThanOrEqual(footer.left)
    await expect(editor.right).toBeLessThanOrEqual(footer.right)
}

export const ReturnUser: Story = {
    play: checkChatWidth,
    decorators: [
        createStoryDecorator({
            activeTask: false,
            clineMessages: [],
            taskHistory: mockTaskHistory,
            isNewUser: true,
            showAnnouncement: false,
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows the home screen populated with conversation history for returning users.",
            },
        },
    },
}

export const ActiveConversation: Story = {
    decorators: [createStoryDecorator({ currentTaskItem: mockTaskHistory[0] })],
    play: checkChatWidth,
    parameters: {
        docs: {
            description: {
                story: "An active conversation showing a typical interaction with Cline, including task creation, tool usage, and AI responses.",
            },
        },
    },
}

export const StreamingResponse: Story = {
    decorators: [createStoryDecorator({ clineMessages: mockStreamingMessages })],
    parameters: {
        docs: {
            description: {
                story: "Shows a streaming response in progress, demonstrating real-time AI response rendering.",
            },
        },
    },
}

// Keep the real composer mounted: a list-only fixture misses competing bottom-follow requests.
function StreamingSummaryPreview() {
    const state = useExtensionState()
    const [lines, setLines] = useState(18)
    const [history] = useState(() =>
        Array.from({ length: 32 }, (_, i) =>
            createMessage(33 - i, "say", i === 28 ? "user_feedback" : "text", `Conversation entry ${i}`),
        ),
    )
    const summary: UiMessage = {
        ts: history[history.length - 1].ts + 1,
        type: "say",
        say: "tool",
        partial: true,
        text: JSON.stringify({ tool: "summarizeTask", compactionStatus: "receiving", content: "- More context\n".repeat(lines) }),
    }
    const value = createMockState(state, { clineMessages: [...history, summary] })
    return (
        <ExtensionStateProviderMock value={{ ...value, taskViewState: { ...value.taskViewState!, phase: "streaming" } }}>
            <button className="shrink-0" onClick={() => setLines((n) => n + 1)} type="button">
                Append summary line
            </button>
            <MockApp />
        </ExtensionStateProviderMock>
    )
}

export const StreamingSummary: Story = {
    render: () => <StreamingSummaryPreview />,
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        const inner = await canvas.findByTestId("compaction-summary-collapsed-window")
        const card = canvas.getByTestId("compaction-card-surface")
        const outer = card.closest<HTMLElement>("[data-virtuoso-scroller]")!
        const append = canvas.getByRole("button", { name: "Append summary line" })
        const gap = (el: HTMLElement) => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop)
        await waitFor(() => {
            for (const viewport of [inner, outer]) {
                expect(viewport.scrollTop).toBeGreaterThan(0)
                expect(gap(viewport)).toBeLessThan(2)
            }
        })

        // A final-position check alone cannot detect a one-frame jump and return.
        const bottom = card.getBoundingClientRect().bottom
        const top = outer.scrollTop
        let movement = 0
        let frame = 0
        const sample = () => {
            movement = Math.max(movement, Math.abs(outer.scrollTop - top), Math.abs(card.getBoundingClientRect().bottom - bottom))
            frame = requestAnimationFrame(sample)
        }
        sample()
        try {
            for (let i = 0; i < 6; i++) {
                const before = inner.scrollTop
                await userEvent.click(append)
                await waitFor(() => expect(inner.scrollTop).toBeGreaterThan(before))
                await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            }
        } finally {
            cancelAnimationFrame(frame)
        }
        await expect(gap(inner)).toBeLessThan(2)
        await expect(movement).toBeLessThan(2)
        const message = card.closest<HTMLElement>(".chat-message")!
        const edge = Math.min(message.getBoundingClientRect().bottom, outer.getBoundingClientRect().bottom)
        await expect(inner.getBoundingClientRect().bottom).toBeLessThanOrEqual(edge + 1)
    },
}

const createLongMessages = (): UiMessage[] => [
    createMessage(30, "say", "task", "Help me build a complete e-commerce application with React, Node.js, and MongoDB"),
    createMessage(
        29.7,
        "say",
        "text",
        "I'll help you build a complete e-commerce application. Let's start by setting up the project structure and implementing the core features step by step.",
    ),
    createMessage(
        29.3,
        "say",
        "tool",
        JSON.stringify({ tool: "newFileCreated", path: "package.json", content: "// Package.json content..." }),
    ),
    createMessage(
        29,
        "say",
        "text",
        "Great! I've set up the initial package.json. Now let's create the backend server with Express and MongoDB integration.",
    ),
    createMessage(
        28.7,
        "say",
        "tool",
        JSON.stringify({ tool: "newFileCreated", path: "server.js", content: "// Express server code..." }),
    ),
    createMessage(
        28.3,
        "say",
        "text",
        "Perfect! The backend server is set up. Now let's create the product model and routes for handling product operations.",
    ),
    createMessage(
        28,
        "say",
        "tool",
        JSON.stringify({ tool: "newFileCreated", path: "models/Product.js", content: "// Product model code..." }),
    ),
    createMessage(
        27.7,
        "say",
        "text",
        "Excellent! The Product model is ready with all necessary fields. Now let's create the React frontend with a modern component structure.",
    ),
    createMessage(27.3, "say", "command", "cd client && npx create-react-app . --template typescript"),
    createMessage(27, "say", "command_output", "Creating a new React app... Success! Created client at /path/to/project/client"),
    createMessage(
        26.7,
        "say",
        "text",
        "Great! The React frontend is set up with TypeScript. Now let's create the main components for our e-commerce application.",
    ),
]

export const LongConversation: Story = {
    decorators: [createStoryDecorator({ clineMessages: createLongMessages() })],
    parameters: {
        docs: {
            description: {
                story: "A longer conversation showing multiple tool uses, file creation, and command execution in a complex development task.",
            },
        },
    },
}

// Optimized message patterns for common scenarios
const createErrorMessages = () => [
    createMessage(5, "say", "task", "Help me fix the build errors in my React application"),
    createMessage(
        4.7,
        "say",
        "text",
        "I'll help you fix the build errors. Let me first examine the current state of your application.",
    ),
    createMessage(4.3, "say", "command", "npm run build"),
    createMessage(4, "say", "error", "Build failed with TypeScript errors in UserProfile.tsx and api.ts"),
    createMessage(
        3.7,
        "say",
        "text",
        "I can see there are TypeScript errors in your code. Let me examine the files and fix these issues.",
    ),
    createMessage(3.3, "say", "tool", JSON.stringify({ tool: "readFile", path: "src/components/UserProfile_1.tsx" })),
    createMessage(3.3, "say", "tool", JSON.stringify({ tool: "readFile", path: "src/components/UserProfile_2.tsx" })),
    createMessage(
        3,
        "say",
        "text",
        "I found the issue. The User type doesn't have a 'username' property. Let me fix this by updating the component to use the correct property name.",
    ),
]

const createAskMessage = (type: UiAsk, text: string): UiMessage => ({
    ts: Date.now() - 60000,
    type: "ask",
    ask: type,
    text,
})

export const ErrorState: Story = {
    decorators: [createStoryDecorator({ clineMessages: createErrorMessages() })],
    parameters: {
        docs: {
            description: {
                story: "Shows how Cline handles and displays error messages, helping users understand and resolve issues.",
            },
        },
    },
}

export const AutoApprovalEnabled: Story = {
    decorators: [
        createStoryDecorator({
            autoApprovalSettings: {
                ...DEFAULT_AUTO_APPROVAL_SETTINGS,
                enabled: true,
            },
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows the interface with auto-approval enabled, allowing Cline to execute certain actions automatically without user confirmation.",
            },
        },
    },
}

const createPlanModeMessages = () => [
    createMessage(5, "say", "task", "Help me refactor my React application to use TypeScript and improve performance"),
    createApiReqMessage(4.9, "Planning analysis request", { tokensIn: 20000, tokensOut: 19500, cost: 0.065 }),
    createMessage(
        4.7,
        "say",
        "text",
        "I'll help you refactor your React application to use TypeScript and improve performance. Let me create a detailed plan for this migration.",
    ),
    createApiReqMessage(4.5, "Detailed planning request", { tokensIn: 20002, tokensOut: 12500, cost: 0.095 }),
    createAskMessage(
        "make_plan",
        "Here's my comprehensive plan for refactoring your React application with TypeScript migration and performance optimization phases.\n\n\n\n\nPhase 1: TypeScript Migration\n1. Set up TypeScript in the project\n2. Rename .js files to .tsx/.ts\n3. Add type definitions for components and props\n4. Fix type errors and ensure type safety\n\nPhase 2: Performance Optimization\n1. Analyze current performance bottlenecks\n2. Implement code-splitting and lazy loading\n3. Optimize rendering with React.memo and useCallback\n4. Minimize bundle size with tree-shaking and minification\n5. Test performance improvements using profiling tools",
    ),
]

export const PlanMode: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: createPlanModeMessages(),
            apiConfiguration: mockApiConfigurationPlan,
            mode: "plan" as const,
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows Cline in Plan mode, where it focuses on creating detailed plans and discussing approaches before implementation.",
            },
        },
    },
}

const createBrowserMessages = () => [
    createMessage(5, "say", "task", "Help me test the login functionality on my web application"),
    createMessage(
        4.7,
        "say",
        "text",
        "I'll help you test the login functionality. Let me launch a browser and navigate to your application.",
    ),
    createMessage(4.3, "say", "browser_action_launch", JSON.stringify({ action: "launch", url: "http://localhost:3000/login" })),
    createMessage(
        4,
        "say",
        "browser_action_result",
        JSON.stringify({ currentUrl: "http://localhost:3000/login", logs: "Page loaded successfully" }),
    ),
    createMessage(
        3.7,
        "say",
        "text",
        "Great! The browser has launched and navigated to your login page. Now let me test the login functionality.",
    ),
    createMessage(3.3, "say", "browser_action", JSON.stringify({ action: "click", coordinate: "400,200" })),
    createMessage(3, "say", "browser_action", JSON.stringify({ action: "type", text: "test@example.com" })),
]

export const BrowserAutomation: Story = {
    decorators: [createStoryDecorator({ clineMessages: createBrowserMessages() })],
    parameters: {
        docs: {
            description: {
                story: "Shows Cline performing browser automation tasks, including launching browsers, clicking elements, and testing web applications.",
            },
        },
    },
}

// Optimized stories using ask message pattern
const createToolApprovalMessages = () => [
    createMessage(5, "say", "task", "Help me read the configuration file"),
    createMessage(4.7, "say", "text", "I need to read a file to understand your configuration."),
    createAskMessage("tool", JSON.stringify({ tool: "readFile", path: "config.json" })),
]

export const ToolApproval: Story = {
    decorators: [createStoryDecorator({ clineMessages: createToolApprovalMessages() })],
    parameters: {
        docs: {
            description: {
                story: "Shows tool approval request with Approve/Reject buttons for file operations.",
            },
        },
    },
}

export const ToolSave: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Update the README file with new instructions"),
                createMessage(4.7, "say", "text", "I'll update your README file with the new instructions."),
                createAskMessage("tool", JSON.stringify({ tool: "editedExistingFile", path: "README.md" })),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows file save request with Save/Reject buttons for file editing operations.",
            },
        },
    },
}

// Quick story generators for common patterns
const quickStory = (name: string, askType: UiAsk, text: string, description: string): Story => ({
    decorators: [
        createStoryDecorator({
            clineMessages: [
                ...createLongMessages(),
                createMessage(6, "say", "task", `Help with ${name.toLowerCase()}`),
                createMessage(5, "say", "reasoning", `Thinking about helping user with ${name.toLowerCase()}`),
                createMessage(4.7, "say", "text", `I'll help you with ${name.toLowerCase()}.`),
                createAskMessage(askType, text),
            ],
        }),
    ],
    parameters: { docs: { description: { story: description } } },
})

export const CommandExecution: Story = quickStory(
    "Command Execution",
    "command",
    "npm install",
    "Shows command execution request with Run Command/Reject buttons.",
)

export const CommandOutput: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createAskMessage("command", "npm install"),
                createAskMessage("command_output", "Installing packages... This may take a few minutes."),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows command output with Proceed While Running button during command execution.",
            },
        },
    },
}

export const CommandForegroundLogLink: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(
                    2,
                    "say",
                    "command",
                    [
                        "python -m tests.random.cli run --suite pyiri --workers 6",
                        "",
                        "Working directory: E:\\workspace\\algorithms\\radar",
                        "Output:",
                        "shard [396, 397] done  395/10000",
                        "📋 Output is large (401 lines, 13KB). Writing to: C:\\Users\\yyk\\AppData\\Local\\Temp\\dline\\command_1788858026082_162.log",
                    ].join("\n"),
                ),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows a foreground command whose large output moved to an owned log file, rendered as a clickable log link.",
            },
        },
    },
}

// Batch create remaining optimized stories
export const ApiRequestFailed = quickStory(
    "API Request Failed",
    "api_req_failed",
    "API request failed due to network timeout. Would you like to retry?",
    "Shows error recovery options with Retry/Start New Task buttons when API requests fail.",
)
export const MistakeLimitReached = quickStory(
    "Mistake Limit",
    "mistake_limit_reached",
    "I've made several attempts to fix this issue but haven't been successful.",
    "Shows mistake limit reached state with Proceed Anyways/Start New Task options.",
)
export const CompletionResult = quickStory(
    "Task Completion",
    "completion_result",
    "Task completed successfully! I've implemented all the requested features.\n\nWould you like to start a new task?\n\n- View Changes\n- Start New Task\n- Resume Previous Task HAS_CHANGES",
    "Shows task completion state with Start New Task button.",
)
export const BrowserActionLaunch = quickStory(
    "Browser Launch",
    "browser_action_launch",
    "Launch browser to test the website at http://localhost:3000",
    "Shows browser action approval with Approve/Reject buttons for browser launch.",
)
export const McpServerUsage = quickStory(
    "MCP Server",
    "use_mcp_server",
    JSON.stringify({ type: "use_mcp_tool", serverName: "demo", toolName: "weather", arguments: '{"city":"New York"}' }),
    "Shows MCP server usage approval with Approve/Reject buttons for external tool usage.",
)
export const Followup = quickStory(
    "Follow-up",
    "followup",
    "What would you like me to work on next?",
    "Shows followup question state where Cline asks for next steps.",
)
export const FollowupLayout: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(6, "say", "task", "检查当前工作区和其他项目的连接状态。"),
                createMessage(
                    5,
                    "ask",
                    undefined,
                    JSON.stringify({
                        question: "先检查哪里？",
                        options: ["只检查当前工作区的连接配置和启动记录", "检查所有项目"],
                        selected: "只检查当前工作区的连接配置和启动记录",
                    }),
                    { ask: "followup" },
                ),
                createMessage(4, "say", "user_feedback", "只检查当前工作区的连接配置和启动记录"),
                createMessage(3, "say", "text", "当前项目连接正常。"),
                createMessage(2.5, "say", "user_feedback", "保留原配置。", {
                    userInputKind: "queued",
                    queuedInputMode: "steering",
                }),
                createMessage(2, "say", "text", "我会保留原配置，只读取连接记录。"),
                createMessage(
                    1.5,
                    "say",
                    "user_feedback",
                    "再检查其他项目的启动记录。如果连接失败，请分别列出对应的工作区、失败原因和重试结果，不要修改任何项目的现有配置。",
                    { userInputKind: "queued", queuedInputMode: "steering" },
                ),
                createMessage(
                    1,
                    "ask",
                    undefined,
                    JSON.stringify({
                        question: "两个项目的连接记录不完整。\n\n需要怎样处理缺失的记录？",
                        options: ["列出缺失记录的项目", "只汇总已有记录"],
                    }),
                    { ask: "followup" },
                ),
            ],
        }),
    ],
}

export const ResumeTask = quickStory(
    "Resume Task",
    "resume_task",
    "Would you like to resume the previous task?",
    "Shows resume task option for continuing interrupted work.",
)
export const NewTaskWithContext = quickStory(
    "New Task",
    "new_task",
    "Start a new task with the current conversation context",
    "Shows new task creation with context preservation option.",
)
export const ApiRequestActive: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "text", "Processing your request...", { partial: true }),
                createApiReqMessage(4.7, "Making API request to generate response", { partial: true }),
            ],
        }),
    ],
    parameters: { docs: { description: { story: "Shows active API request state with Cancel button available." } } },
}
export const MakePlanResponse = quickStory(
    "Make Plan Response",
    "make_plan",
    "Here's my comprehensive plan for refactoring your React application with TypeScript migration and performance optimization phases.\n\n\n\n\nPhase 1: TypeScript Migration\n1. Set up TypeScript in the project\n2. Rename .js files to .tsx/.ts\n3. Add type definitions for components and props\n4. Fix type errors and ensure type safety\n\nPhase 2: Performance Optimization\n1. Analyze current performance bottlenecks\n2. Implement code-splitting and lazy loading\n3. Optimize rendering with React.memo and useCallback\n4. Minimize bundle size with tree-shaking and minification\n5. Test performance improvements using profiling tools",
    "Shows plan mode response where Cline presents a detailed plan for user approval.",
)
export const CondenseConversation = quickStory(
    "Condense Conversation",
    "condense",
    "Would you like me to condense the conversation to improve performance?",
    "Shows utility action to condense conversation for better performance.",
)
export const ReportBug = quickStory(
    "Report Bug",
    "report_bug",
    JSON.stringify({
        steps_to_reproduce: "1. Open Cline\n2. Start a new task\n3. Observe the error",
        what_happened: "Cline crashes unexpectedly",
    }),
    "Shows utility action to report bugs to the GitHub repository.",
)
export const ResumeCompletedTask = quickStory(
    "Resume Completed Task type",
    "resume_completed_task",
    "The previous task has been completed. Would you like to start a new task?",
    "Shows Start New Task option for resume completed task.",
)

export const ShellIntegrationWarningWithSuggestion: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Run a command"),
                createMessage(4.7, "say", "text", "I'll run the command for you."),
                createMessage(4.5, "say", "shell_integration_warning_with_suggestion", ""),
            ],
            vscodeTerminalExecutionMode: "vscodeTerminal",
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows shell integration warning with suggestion to enable Background Terminal mode.",
            },
        },
    },
}

export const ShellIntegrationWarningBackgroundEnabled: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Run a command"),
                createMessage(4.7, "say", "text", "I'll run the command for you."),
                createMessage(4.5, "say", "shell_integration_warning_with_suggestion", ""),
            ],
            vscodeTerminalExecutionMode: "backgroundExec",
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows shell integration warning when Background Terminal mode is already enabled.",
            },
        },
    },
}

export const ShellIntegrationWarning: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Run a command"),
                createMessage(4.7, "say", "text", "I'll run the command for you."),
                createMessage(4.5, "say", "shell_integration_warning", ""),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows an incomplete result and directs users to Dline's integration timeout and terminal profile settings.",
            },
        },
    },
}

export const ErrorRetryInProgress: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Process a request"),
                createMessage(4.7, "say", "text", "Attempting to process your request."),
                createMessage(
                    4.5,
                    "say",
                    "error_retry",
                    JSON.stringify({ attempt: 2, maxAttempts: 5, delaySeconds: 10, failed: false }),
                ),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows auto-retry in progress with attempt count and delay.",
            },
        },
    },
}

export const ErrorRetryFailed: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Process a request"),
                createMessage(4.7, "say", "text", "Attempting to process your request."),
                createMessage(
                    4.5,
                    "say",
                    "error_retry",
                    JSON.stringify({ attempt: 5, maxAttempts: 5, delaySeconds: 0, failed: true }),
                ),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows auto-retry failed after max attempts with manual intervention required.",
            },
        },
    },
}

/** The `error_retry` payload a subscription Provider sends for an exhausted window. */
function usageLimitPayload(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
        errorMessage: "Individual quota reached. Please upgrade your subscription to increase your limits.",
        usageLimit: {
            quotaType: "5hour",
            label: "Antigravity 5h",
            resetAt: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
            windowSeconds: 18_000,
            nextCheckAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
            check: 1,
            maxChecks: 21,
            failed: false,
            ...overrides,
        },
    })
}

export const UsageLimitFiveHour: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Process a request"),
                createMessage(4.7, "say", "text", "Attempting to process your request."),
                createMessage(4.5, "say", "error_retry", usageLimitPayload()),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows an exhausted five-hour quota counting down to its reset, with the next automatic check.",
            },
        },
    },
}

export const UsageLimitStopped: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Process a request"),
                createMessage(4.7, "say", "text", "Attempting to process your request."),
                createMessage(
                    4.5,
                    "say",
                    "error_retry",
                    usageLimitPayload({ check: 21, failed: true, nextCheckAt: new Date().toISOString() }),
                ),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows a quota still exhausted after its reset, where automatic checks stop and the task waits for the user.",
            },
        },
    },
}

export const GenerateExplanationInProgress: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Explain my recent changes"),
                createMessage(4.7, "say", "text", "I'll generate an explanation of your changes."),
                createMessage(
                    4.5,
                    "say",
                    "generate_explanation",
                    JSON.stringify({
                        title: "Authentication refactor",
                        fromRef: "abc123def",
                        toRef: "working directory",
                        status: "generating",
                    }),
                ),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Legacy generation progress is invisible in the conversation.",
            },
        },
    },
}

export const GenerateExplanationComplete: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Explain my recent changes"),
                createMessage(4.7, "say", "text", "I'll generate an explanation of your changes."),
                createMessage(
                    4.5,
                    "say",
                    "generate_explanation",
                    JSON.stringify({
                        title: "Authentication refactor",
                        fromRef: "abc123def",
                        toRef: "xyz789ghi",
                        status: "complete",
                    }),
                ),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "An editor explanation does not create a completion card in chat.",
            },
        },
    },
}

export const GenerateExplanationError: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Explain my recent changes"),
                createMessage(4.7, "say", "text", "I'll generate an explanation of your changes."),
                createMessage(
                    4.5,
                    "say",
                    "generate_explanation",
                    JSON.stringify({
                        title: "Authentication refactor",
                        fromRef: "abc123def",
                        toRef: "",
                        status: "error",
                        error: "Failed to generate explanation: Git repository not found",
                    }),
                ),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Restoring a failed explanation neither draws an error row nor repeats its notification.",
            },
        },
    },
}

export const GenerateExplanationCancelled: Story = {
    decorators: [
        createStoryDecorator({
            clineMessages: [
                createMessage(5, "say", "task", "Explain my recent changes"),
                createMessage(4.7, "say", "text", "I'll generate an explanation of your changes."),
                createMessage(
                    4.5,
                    "say",
                    "generate_explanation",
                    JSON.stringify({
                        title: "Authentication refactor",
                        fromRef: "abc123def",
                        toRef: "",
                        status: "generating",
                    }),
                ),
                createMessage(4.3, "ask", undefined, "Task was cancelled", { ask: "resume_task" }),
            ],
        }),
    ],
    parameters: {
        docs: {
            description: {
                story: "Resuming the task does not revive the old explanation spinner.",
            },
        },
    },
}

// Diff Edit Stories - New Format
const createNewFormatMultiFileMessages = () => [
    createMessage(5, "say", "task", "Help me refactor the authentication module"),
    createMessage(4.7, "say", "text", "I'll help you refactor the authentication module. Let me make the necessary changes."),
    createSayToolMessage(
        4.3,
        {
            tool: "editedExistingFile",
            path: "src/auth/types.ts",
            startLineNumbers: [1, 12, 27, 1],
            content: `*** Begin Patch
*** Add File: src/auth/types.ts
+export interface User {
+  id: string
+  email: string
+  role: 'admin' | 'user'
+}
+
+export interface AuthState {
+  user: User | null
+  isAuthenticated: boolean
+}

*** Update File: src/auth/login.ts
@@
-function login(email, password) {
-  return fetch('/api/login', {
+function login(email: string, password: string): Promise<AuthState> {
+  return fetch('/api/login', {
	 method: 'POST',
-    body: { email, password }
+    body: JSON.stringify({ email, password }),
+    headers: { 'Content-Type': 'application/json' }
   })
 }
@@
-export default login
+export { login }

*** Delete File: src/auth/old-utils.js
-function deprecatedHelper() {
-  console.log('This is deprecated')
-}
-
-module.exports = { deprecatedHelper }
*** End Patch`,
        },
        { partial: false },
    ),
]

const layoutMetrics = {
    totalTokensIn: 17_000,
    totalTokensOut: 8_400,
    totalCacheReads: 78_000,
    totalCacheWrites: 5_000,
    cacheHitRate: 78,
    requestsPerMinute: 6,
    tokensPerMinute: 12_800,
    currency: "USD",
    totalCost: 0.224,
}

const layoutRounds = [
    { ago: 4.9, tokensIn: 4000, tokensOut: 1200, cacheReads: 14000, cacheWrites: 2000, duration: 24000 },
    { ago: 3.05, tokensIn: 3000, tokensOut: 1350, cacheReads: 16000, cacheWrites: 1000, duration: 18000 },
    { ago: 2.47, tokensIn: 8000, tokensOut: 4800, cacheReads: 30000, cacheWrites: 2000, duration: 40000 },
    { ago: 1.55, tokensIn: 2000, tokensOut: 1050, cacheReads: 18000, cacheWrites: 0, duration: 5000 },
].map(({ ago, duration, ...usage }) => ({
    message: createMessage(ago, "say", "api_req_started", JSON.stringify({ ...usage, cost: 0.056 })),
    duration,
    usage,
}))

function TaskLayoutPreview({ language = "zh-CN" }: { language?: "zh-CN" | "en" }) {
    const state = useExtensionState()
    const [apiConfiguration, setConfiguration] = useState(state.apiConfiguration)
    const [expandTaskHeader, setExpandTaskHeader] = useState(true)
    const [inputQueue, setInputQueue] = useState(state.inputQueue)
    const { activities } = useTaskActivities(state.taskViewState?.taskId, "layout-opening")
    const messages = useLayoutTrajectory(state.taskTitleMessage, state.clineMessages)
    useEffect(() => {
        const queue = spyOn(TaskServiceClient, "mutateInputQueue").mockImplementation(async (request) => {
            setInputQueue((current) =>
                current?.flatMap((entry) => {
                    if (entry.id === request.remove?.entryId) return []
                    if (entry.id === request.setPaused?.entryId) return [{ ...entry, paused: request.setPaused.paused }]
                    if (entry.id === request.toggleMode?.entryId) {
                        return [{ ...entry, mode: entry.mode === "steering" ? "queued" : "steering" }]
                    }
                    if (entry.id === request.beginEdit?.entryId) return [{ ...entry, editing: true }]
                    if (entry.id === request.cancelEdit?.entryId) return [{ ...entry, editing: false }]
                    return [entry]
                }),
            )
            return MutateInputQueueResponse.create({ accepted: true, result: "accepted" })
        })
        const update = spyOn(StateServiceClient, "updateTaskSettings").mockImplementation(async ({ settings }) => {
            const tier = taskServiceTierOverrideFromFields({
                kind: settings?.actModeServiceTierOverrideKind,
                tier: settings?.actModeServiceTierOverrideTier,
            })
            if (tier) setConfiguration((current) => ({ ...current, actModeServiceTierOverride: tier }))
            return {}
        })
        return () => {
            update.mockRestore()
            queue.mockRestore()
        }
    }, [])
    return (
        <ExtensionStateProviderMock
            value={{
                ...state,
                apiConfiguration,
                clineMessages: messages.map((message) => previewCommand(message, activities)),
                expandTaskHeader,
                inputQueue,
                setExpandTaskHeader,
                taskViewState: state.taskViewState && { ...state.taskViewState, taskInstanceId: "layout-opening" },
            }}>
            <UiLanguageProvider language={language}>
                <ChatGrouping.Provider value={groupLayoutRows}>
                    <MockApp />
                </ChatGrouping.Provider>
            </UiLanguageProvider>
        </ExtensionStateProviderMock>
    )
}

export const TaskLayout: Story = {
    beforeEach: () => {
        const profiles = spyOn(FileServiceClient, "getApiProfiles").mockResolvedValue(
            ApiProfilesResponse.create({
                profiles: [
                    {
                        id: "layout-profile",
                        name: "Codex",
                        provider: "openai-codex",
                        modelId: "layout-model",
                        openaiCodex: { serviceTier: "auto", serviceTierEnabled: true, reasoning: { effort: "high" } },
                        modelInfo: {
                            id: "layout-model",
                            capabilities: {
                                contextWindow: 200_000,
                                supportsReasoning: true,
                                thinking: {
                                    supported: true,
                                    mode: "effort",
                                    effortLevels: ["low", "medium", "high", "xhigh"],
                                    defaultEffort: "high",
                                },
                            },
                        },
                        enabled: true,
                        usedFor: ["act", "plan"],
                    },
                ],
            }),
        )
        const speech = spyOn(SpeechServiceClient, "listSpeechProfiles").mockResolvedValue(
            SpeechProfilesResponse.create({ enabled: true, recorderAvailable: false }),
        )
        const subscription = spyOn(SpeechServiceClient, "subscribeToSpeechInput").mockReturnValue(() => {})
        const restoreActivities = mockActivities()
        const tools = [
            spyOn(UiServiceClient, "openUrl").mockResolvedValue({}),
            spyOn(UiServiceClient, "openImageArtifact").mockResolvedValue({}),
            spyOn(UiServiceClient, "getImageArtifact").mockResolvedValue(sampleImage),
            spyOn(UiServiceClient, "getImagePreview").mockResolvedValue(sampleImage),
            spyOn(TaskServiceClient, "openUiPreview").mockResolvedValue({}),
            spyOn(FileServiceClient, "openImage").mockResolvedValue({}),
            spyOn(FileServiceClient, "copyToClipboard").mockResolvedValue({}),
        ]
        const log = spyOn(FileServiceClient, "openFile").mockResolvedValue({})
        const checklist = spyOn(FileServiceClient, "openFocusChainFile").mockResolvedValue({})
        const exists = spyOn(FileServiceClient, "ifFileExistsRelativePath").mockResolvedValue({ value: true })
        const file = spyOn(FileServiceClient, "openFileRelativePath").mockImplementation(async ({ value }) => {
            if (value.startsWith("src/integration/")) throw new Error("Story file not found")
            return {}
        })
        const metrics = spyOn(TaskServiceClient, "getTaskRateMetrics").mockImplementation(async (request) => {
            if (request.resolution === TaskRateMetricsResolution.TASK_RATE_METRICS_RESOLUTION_DAY) {
                return GetTaskRateMetricsResponse.create({
                    taskId: request.taskId,
                    taskInstanceId: request.taskInstanceId,
                    points: layoutRounds
                        .filter(({ message }) => message.ts >= request.startMs && message.ts < request.endMs)
                        .map(({ usage, duration }) => ({
                            providerRoundCount: 1,
                            providerDurationMs: duration,
                            usageAvailable: true,
                            usageQuality: TaskRateUsageQuality.TASK_RATE_USAGE_QUALITY_EXACT,
                            inputTokens: usage.tokensIn,
                            outputTokens: usage.tokensOut,
                            cacheUsageAvailable: true,
                            cacheReadTokens: usage.cacheReads,
                            cacheWriteTokens: usage.cacheWrites,
                        })),
                })
            }
            const bucketMs = (request.endMs - request.startMs) / request.maxPoints
            return GetTaskRateMetricsResponse.create({
                taskId: request.taskId,
                taskInstanceId: request.taskInstanceId,
                points: [0.1, 0.2, 0.15, 0.3, 0.25].map((ratio, index, series) => {
                    const bucketStartMs = request.endMs - (series.length - index) * bucketMs
                    return {
                        bucketStartMs,
                        bucketEndMs: bucketStartMs + bucketMs,
                        usageAvailable: true,
                        cacheUsageAvailable: true,
                        inputTokens: layoutMetrics.totalTokensIn * ratio,
                        outputTokens: layoutMetrics.totalTokensOut * ratio,
                        cacheReadTokens: layoutMetrics.totalCacheReads * ratio,
                        cacheWriteTokens: layoutMetrics.totalCacheWrites * ratio,
                        cacheHitRate: layoutMetrics.cacheHitRate,
                        tokensPerMinute: layoutMetrics.tokensPerMinute,
                        requestsPerMinute: layoutMetrics.requestsPerMinute,
                    }
                }),
            })
        })
        return () => {
            restoreActivities()
            for (const tool of tools) tool.mockRestore()
            log.mockRestore()
            checklist.mockRestore()
            subscription.mockRestore()
            speech.mockRestore()
            file.mockRestore()
            exists.mockRestore()
            metrics.mockRestore()
            profiles.mockRestore()
        }
    },
    decorators: [
        createStoryDecorator({
            ...layoutWorkspaces,
            backgroundEditEnabled: true,
            profileCatalogRevision: 2,
            speechInputEnabled: true,
            apiMetrics: layoutMetrics,
            lastApiReqTotalTokens: 73_000,
            contextWindowIndicator: {
                taskId: "storybook-task",
                revision: 1,
                epoch: 1,
                phase: "stable",
                durableContextTokens: 70_000,
                pendingSendTokens: 0,
                receivingTokens: 0,
                stagedTokens: 2_000,
                environmentTokens: 1_000,
                contextWindow: 200_000,
                mode: "act",
                updatedAt: 1,
                lineage: { kind: "baseline" },
                durableComposition: {
                    basePrompt: 8_000,
                    userRules: 2_000,
                    skills: 1_000,
                    workflows: 500,
                    toolDefinitions: 4_000,
                    mcpToolDefinitions: 3_500,
                },
            },
            apiConfiguration: createApiConfig({ actModeProfileId: "layout-profile", planModeProfileId: "layout-profile" }),
            focusChainTiming: { startedAt: new Date("2026-12-16T12:36:02").getTime() },
            focusChainHistory: [
                "## Completed — 2026-12-16 12:10:21 UTC+8",
                "# 文件操作检查",
                "- [x] 识别需要迁移的测试文件",
                "- [x] 保留已有配置和失败记录",
                "- [ ] 迁移已停用的工作区",
                withChecklistTiming("## Completed — 2026-12-16 12:25:38 UTC+8", {
                    startedAt: new Date("2026-12-16T12:12:06").getTime(),
                    endedAt: new Date("2026-12-16T12:25:38").getTime(),
                }),
                "# 工作区切换",
                "- [x] 检查多根工作区路径",
                "- [x] 验证切换后配置保持不变",
            ].join("\n"),
            currentFocusChainChecklist: [
                "# 工作区连接检查",
                "- [x] 检查项目和任务的连接配置",
                "- [x] 更新文件操作和工作区切换逻辑",
                "- [ ] 验证连接失败后的重试和取消",
            ].join("\n"),
            clineMessages: [
                createMessage(5, "say", "task", "检查项目的连接配置，并为文件操作和工作区切换补充回归测试。"),
                layoutRounds[0].message,
                createMessage(
                    4.8,
                    "say",
                    "text",
                    "我会先检查[工作区配置](src/integration/tests/workspace.test.ts#L12)，再用隔离的测试数据验证连接、重试和取消。服务端返回的详细错误会保留在诊断区，避免长消息占据操作按钮的位置。",
                ),
                ...createNewFormatMultiFileMessages().slice(2),
                createMessage(3.1, "say", "user_feedback", "把连接失败后手动重试的场景也加进测试，已有的工作区配置要保留。", {
                    userInputKind: "direct",
                }),
                layoutRounds[1].message,
                createSayToolMessage(3, { tool: "actModeRespond", content: "我会保留现有配置，补上失败后重试的测试。" }),
                ...["session", "workspace", "history", "connection"].map((name, index) =>
                    createSayToolMessage(2.9 - index / 10, {
                        tool: "editedExistingFile",
                        path: `src/integration/tests/${name}.test.ts`,
                        startLineNumbers: [11 + index],
                        content: `*** Begin Patch\n*** Update File: src/integration/tests/${name}.test.ts\n@@\n-const enabled = true\n+const enabled = settings.enabled\n*** End Patch`,
                    }),
                ),
                createMessage(
                    2.5,
                    "ask",
                    undefined,
                    JSON.stringify({
                        response: "**工作区验证计划**\n\n1. 隔离测试配置，保留已有文件。\n2. 模拟断线，检查重试与取消。",
                    }),
                    { ask: "make_plan" },
                ),
                createMessage(2.48, "say", "user_feedback", "按计划验证。"),
                layoutRounds[2].message,
                ...toolCardTranscript(),
                createSayToolMessage(1.8, { tool: "statusUpdate", content: "连接失败、手动重试和取消场景已验证。" }),
                createMessage(
                    1.6,
                    "ask",
                    undefined,
                    JSON.stringify({
                        title: "工作区连接验证报告",
                        content:
                            "**测试结果**\n\n重试后连接恢复，取消后不再发起请求。\n\n**文件冲突**\n\n目标文件已存在，移动未执行，原配置保留。",
                    }),
                    { ask: "generate_report" },
                ),
                createMessage(1.57, "say", "user_feedback", "保留原配置。", {
                    userInputKind: "queued",
                    queuedInputMode: "steering",
                }),
                layoutRounds[3].message,
                createMessage(1.45, "say", "completion_result", "已保留工作区配置，并完成重试与取消验证。"),
                createMessage(1.4, "say", "user_feedback", "原配置会被覆盖吗？", { userInputKind: "direct" }),
                createMessage(
                    1.2,
                    "ask",
                    undefined,
                    JSON.stringify({ response: "不会。目标路径已有文件，`config/local.json` 仍在原处。" }),
                    { ask: "qna_respond" },
                ),
                createMessage(1.1, "say", "user_feedback", "继续检查工作区。"),
                createMessage(
                    1,
                    "ask",
                    undefined,
                    JSON.stringify({
                        question: "还需要验证其他工作区吗？",
                        options: ["继续验证多根工作区", "只验证当前工作区"],
                    }),
                    { ask: "followup" },
                ),
                // The live MCP start is not a drawn row; the follow-up remains the active interaction.
                createMessage(0.9, "say", "mcp_server_request_started", ""),
            ],
        }),
    ],
    render: () => <TaskLayoutPreview />,
    play: async (context) => {
        await checkChatWidth(context)
        const canvas = within(context.canvasElement)
        const body = within(context.canvasElement.ownerDocument.body)
        const option = await canvas.findByText("只验证当前工作区")
        const rail = within(await canvas.findByTestId("trajectory-rail"))
        const turns = rail.getAllByTestId("trajectory-turn")
        await expect(turns[0]).toHaveAttribute("data-turn-index", "0")
        await expect(turns.map((turn) => turn.getAttribute("aria-label"))).toEqual([
            expect.stringContaining("检查项目的连接配置"),
            expect.stringContaining("把连接失败后手动重试"),
            expect.stringContaining("保留原配置。"),
            expect.stringContaining("原配置会被覆盖吗？"),
        ])
        const scroller = option.closest("[data-virtuoso-scroller]")!
        await waitFor(() =>
            expect(option.getBoundingClientRect().bottom).toBeLessThanOrEqual(scroller.getBoundingClientRect().bottom),
        )
        const sentence = await canvas.findByText("继续检查工作区。")
        const bubble = sentence.closest("article")!
        const range = sentence.ownerDocument.createRange()
        range.selectNodeContents(sentence)
        const rightInset = bubble.getBoundingClientRect().right - range.getBoundingClientRect().right
        await expect(Math.abs(rightInset - Number.parseFloat(getComputedStyle(bubble).paddingRight))).toBeLessThan(1)

        const tabs = canvas.getByRole("tablist")
        const top = tabs.getBoundingClientRect().top
        const checklist = canvas.getByRole("button", { name: "展开专注链" })
        await userEvent.click(checklist)
        await userEvent.unhover(checklist)
        const list = await body.findByTestId("focus-chain-expanded-content")
        await expect(tabs.getBoundingClientRect().top).toBeCloseTo(top)
        await waitFor(() => expect(within(list).getByTestId("focus-chain-history")).toBeVisible())
        await userEvent.click(list)
        await expect(FileServiceClient.openFocusChainFile).toHaveBeenCalledWith(
            expect.objectContaining({ value: "storybook-task" }),
        )
        await userEvent.keyboard("{Escape}")
    },
}

export const SteeringQueue: Story = {
    beforeEach: TaskLayout.beforeEach,
    decorators: [
        createStoryDecorator({
            taskTitle: "核对引导输入与普通排队项",
            clineMessages: [createMessage(1, "say", "user_feedback", "检查输入区布局。")],
            inputQueue: [
                { id: "short", sequence: 1, mode: "steering", text: "a", images: [], files: [] },
                { id: "queued", sequence: 2, mode: "queued", text: "完成后核对差异。", images: [], files: [] },
                {
                    id: "long",
                    sequence: 3,
                    mode: "steering",
                    text: "检查窄窗口中较长内容的换行。".repeat(5),
                    images: [],
                    files: [],
                },
            ],
        }),
    ],
    render: () => <TaskLayoutPreview />,
    play: async ({ canvasElement }) => {
        await userEvent.click(await within(canvasElement).findByTestId("input-queue-toggle"))
        const overlay = await within(canvasElement.ownerDocument.body).findByTestId("input-queue-overlay")
        const rows = within(overlay).getAllByRole("option")
        await waitFor(() => {
            expect(rows).toHaveLength(3)
            for (const row of rows) expect(row.offsetWidth).toBe(rows[1].offsetWidth)
            expect(overlay.scrollWidth).toBeLessThanOrEqual(overlay.clientWidth)
        })
    },
}

export const TaskLayoutEnglish: Story = {
    beforeEach: TaskLayout.beforeEach,
    decorators: TaskLayout.decorators,
    render: () => <TaskLayoutPreview language="en" />,
}

export const DiffEditNewFormat: Story = {
    decorators: [createStoryDecorator({ backgroundEditEnabled: true, clineMessages: createNewFormatMultiFileMessages() })],
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        const toggles = await canvas.findAllByRole("button", { expanded: false, name: /\.(ts|js)$/ })
        await expect(toggles).toHaveLength(4)
        for (const toggle of toggles) await userEvent.click(toggle)
        const group = canvas.getByTestId("diff-edit-scroll")
        await expect(within(group).getAllByTestId("diff-edit-body")).toHaveLength(4)
        const list = group.closest("[data-virtuoso-scroller]")
        await expect(list).not.toBeNull()
        for (let node: HTMLElement | null = group; node && node !== list; node = node.parentElement) {
            // Virtuoso's positioning layer can overflow visibly without scrolling or clipping the cards.
            if (node.scrollHeight > node.clientHeight + 1) await expect(getComputedStyle(node).overflowY).toBe("visible")
        }
    },
    parameters: {
        docs: {
            description: {
                story: "Shows the new diff edit format with multiple file operations (Add, Update, Delete) displayed in an organized, expandable view.",
            },
        },
    },
}

export const DiffEditNewFormatStreaming: Story = {
    decorators: [
        (Story) => {
            const baseState = useExtensionState()
            const [messages, setMessages] = useState<UiMessage[]>([
                createMessage(5, "say", "task", "Add TypeScript types to the user module"),
                createMessage(4.7, "say", "text", "I'll add TypeScript types to improve type safety."),
            ])
            const mockState = useMemo(
                () => createMockState(baseState, { backgroundEditEnabled: true, clineMessages: messages }),
                [baseState, messages],
            )

            useEffect(() => {
                // Simulate streaming: progressively add more content
                const partialPatch = `*** Begin Patch
*** Update File: src/user/profile.ts
@@
-interface UserProfile {
-  name: string
+interface UserProfile {
+  id: string
+  name: string`

                const morePatch =
                    partialPatch +
                    `
+  email: string
+  createdAt: Date`

                const completePatch =
                    morePatch +
                    `
+}
*** End Patch`

                // Add initial partial message
                const timer1 = setTimeout(() => {
                    setMessages((prev: UiMessage[]) => [
                        ...prev,
                        createSayToolMessage(
                            4.3,
                            {
                                tool: "editedExistingFile",
                                path: "src/user/profile.ts",
                                content: partialPatch,
                            },
                            { partial: true },
                        ),
                    ])
                }, 500)

                // Add more content
                const timer2 = setTimeout(() => {
                    setMessages((prev: UiMessage[]) => {
                        const updated = [...prev]
                        updated[updated.length - 1] = createSayToolMessage(
                            4.3,
                            {
                                tool: "editedExistingFile",
                                path: "src/user/profile.ts",
                                content: morePatch,
                            },
                            { partial: true },
                        )
                        return updated
                    })
                }, 1500)

                // Complete the patch
                const timer3 = setTimeout(() => {
                    setMessages((prev: UiMessage[]) => {
                        const updated = [...prev]
                        updated[updated.length - 1] = createSayToolMessage(
                            4.3,
                            {
                                tool: "editedExistingFile",
                                path: "src/user/profile.ts",
                                content: completePatch,
                            },
                            { partial: false },
                        )
                        return updated
                    })
                }, 2500)

                return () => {
                    clearTimeout(timer1)
                    clearTimeout(timer2)
                    clearTimeout(timer3)
                }
            }, [])

            return (
                <ExtensionStateProviderMock value={mockState}>
                    <Story />
                </ExtensionStateProviderMock>
            )
        },
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows the new diff edit format while streaming (incomplete patch without End Patch marker).",
            },
        },
    },
}

// Diff Edit Stories - Replace Diff Edit Format
const createReplaceDiffFormatPatchMessages = () => [
    createMessage(5, "say", "task", "Fix the validation logic in the form"),
    createMessage(4.7, "say", "text", "I'll fix the validation logic using the updated pattern."),
    createSayToolMessage(4.3, {
        tool: "editedExistingFile",
        path: "src/auth/types.ts",
        content: `------- SEARCH
function validateEmail(email) {
  return email.includes('@')
}
=======
function validateEmail(email: string): boolean {
  const emailRegex = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/
  return emailRegex.test(email)
}
+++++++ REPLACE`,
    }),
]

export const DiffEditReplaceDiffFormat: Story = {
    decorators: [createStoryDecorator({ backgroundEditEnabled: true, clineMessages: createReplaceDiffFormatPatchMessages() })],
    parameters: {
        docs: {
            description: {
                story: "Shows the old SEARCH/REPLACE diff format (backward compatibility) with complete markers, automatically converted to the new format display.",
            },
        },
    },
}

export const DiffEditReplaceDiffFormatStreaming: Story = {
    decorators: [
        (Story) => {
            const baseState = useExtensionState()
            const [messages, setMessages] = useState<UiMessage[]>([
                createMessage(5, "say", "task", "Update error handling"),
                createMessage(4.7, "say", "text", "I'll improve the error handling in the API client."),
            ])
            const mockState = useMemo(
                () => createMockState(baseState, { backgroundEditEnabled: true, clineMessages: messages }),
                [baseState, messages],
            )

            useEffect(() => {
                const completePatch = `------- SEARCH
try {
  const response = await fetch(url)
  return response.json()
} catch (error) {
  console.error(error)
}
=======
try {
  const response = await fetch(url)
  if (!response.ok) {
	throw new Error(\`HTTP error! status: \${response.status}\`)
  }
  return response.json()
} catch (error) {
  console.error('API request failed:', error)
  throw error
}
+++++++ REPLACE`

                const patchChunks = completePatch.split("\n")
                let currentIndex = 0

                const intervalId = setInterval(() => {
                    if (currentIndex >= patchChunks.length) {
                        clearInterval(intervalId)
                        return
                    }

                    setMessages((prev: UiMessage[]) => {
                        const updated = [...prev]
                        updated[updated.length - 1] = createSayToolMessage(
                            4.3,
                            {
                                tool: "editedExistingFile",
                                path: "src/auth/types.ts",
                                content: patchChunks.slice(0, currentIndex + 1).join("\n"),
                            },
                            { partial: currentIndex !== patchChunks.length - 1 },
                        )
                        return updated
                    })

                    currentIndex++
                }, 500)

                return () => clearInterval(intervalId)
            }, [])

            return (
                <ExtensionStateProviderMock value={mockState}>
                    <Story />
                </ExtensionStateProviderMock>
            )
        },
    ],
    parameters: {
        docs: {
            description: {
                story: "Shows the old SEARCH/REPLACE diff format while streaming (incomplete, missing REPLACE marker), demonstrating graceful handling of partial content.",
            },
        },
    },
}

// Combined example showing both formats in one conversation
const createMixedFormatMessages = () => [
    createMessage(5, "say", "task", "Refactor the entire authentication system"),
    createMessage(4.7, "say", "text", "I'll refactor the authentication system. Starting with the login function."),
    createSayToolMessage(4.5, {
        tool: "editedExistingFile",
        path: "src/auth/types.ts",
        content: `------- SEARCH
function login(username, password) {
  return authenticateUser(username, password)
}
=======
async function login(username: string, password: string): Promise<AuthResult> {
  return await authenticateUser(username, password)
}
+++++++ REPLACE`,
    }),
    createMessage(4.3, "say", "text", "Great! Now let me add the type definitions and update the authentication module."),
    createSayToolMessage(4.0, {
        tool: "editedExistingFile",
        path: "src/auth/types.ts",
        content: `*** Begin Patch
*** Add File: src/auth/types.ts
+export interface AuthResult {
+  success: boolean
+  token?: string
+  error?: string
+}
+
+export interface LoginCredentials {
+  username: string
+  password: string
+}

*** Update File: src/auth/authenticate.ts
@@
-function authenticateUser(username, password) {
+async function authenticateUser(username: string, password: string): Promise<AuthResult> {
   // Authentication logic
+  return { success: true, token: 'mock-token' }
 }
*** End Patch`,
    }),
]

export const DiffEditMixedFormats: Story = {
    decorators: [createStoryDecorator({ clineMessages: createMixedFormatMessages() })],
    parameters: {
        docs: {
            description: {
                story: "Shows a conversation using both search / replace and apply patch diff formats, demonstrating seamless backward compatibility and format detection.",
            },
        },
    },
}
