import { fireEvent, render, screen, within } from "@testing-library/react"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { ExtensionStateContextProvider } from "@/context/ExtensionStateContext"
import OllamaModelPicker from "../OllamaModelPicker"

// Mock the ExtensionStateContext
vi.mock("../../../context/ExtensionStateContext", async (importOriginal) => {
    const actual = await importOriginal()
    return {
        ...(actual || {}),
        useExtensionState: vi.fn(() => ({
            apiConfiguration: {
                apiProvider: "ollama",
                ollamaModelId: "llama2",
            },
            setApiConfiguration: vi.fn(),
        })),
    }
})

describe("OllamaModelPicker Component", () => {
    vi.clearAllMocks()
    const mockPostMessage = vi.fn()
    const mockOnModelChange = vi.fn()

    beforeEach(() => {
        //@ts-expect-error - vscode is not defined in the global namespace in test environment
        global.vscode = { postMessage: mockPostMessage }
        mockOnModelChange.mockClear()
    })

    it("filters and highlights the matching model, then selects its original ID", () => {
        function ControlledPicker() {
            const [selected, setSelected] = useState("")
            return (
                <OllamaModelPicker
                    ollamaModels={["llama2", "mistral", "codellama"]}
                    onModelChange={(id) => {
                        setSelected(id)
                        mockOnModelChange(id)
                    }}
                    placeholder="Select an Ollama model..."
                    selectedModelId={selected}
                />
            )
        }
        render(
            <ExtensionStateContextProvider>
                <ControlledPicker />
            </ExtensionStateContextProvider>,
        )
        const input = screen.getByPlaceholderText("Select an Ollama model...")
        fireEvent.focus(input)
        const list = screen.getByRole("listbox")
        expect(within(list).getAllByRole("option")).toHaveLength(3)

        fireEvent.input(input, { target: { value: "code" } })
        const [option] = within(list).getAllByRole("option")
        expect(within(list).getAllByRole("option")).toHaveLength(1)
        expect(option).toHaveTextContent("codellama")
        expect(option.querySelector(".ollama-model-item-highlight")).toHaveTextContent(/^code$/)
        mockOnModelChange.mockClear()
        fireEvent.click(option)

        expect(mockOnModelChange).toHaveBeenCalledExactlyOnceWith("codellama")
        expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    })

    it("clears input when clear button is clicked", () => {
        render(
            <ExtensionStateContextProvider>
                <OllamaModelPicker
                    ollamaModels={["llama2", "mistral", "codellama"]}
                    onModelChange={mockOnModelChange}
                    selectedModelId="llama2"
                />
            </ExtensionStateContextProvider>,
        )

        // Clear button should be visible when there's a value
        const clearButton = screen.getByLabelText("Clear search")
        fireEvent.click(clearButton)

        // Check if onModelChange was called with empty string
        expect(mockOnModelChange).toHaveBeenCalledWith("")
    })

    it("updates search term when selectedModelId changes externally", () => {
        const { rerender } = render(
            <ExtensionStateContextProvider>
                <OllamaModelPicker
                    ollamaModels={["llama2", "mistral", "codellama"]}
                    onModelChange={mockOnModelChange}
                    selectedModelId="llama2"
                />
            </ExtensionStateContextProvider>,
        )

        // Check initial value
        const modelSearchInput = screen.getByPlaceholderText("Search and select a model...")
        expect(modelSearchInput).toHaveValue("llama2")

        // Rerender with different selectedModelId
        rerender(
            <ExtensionStateContextProvider>
                <OllamaModelPicker
                    ollamaModels={["llama2", "mistral", "codellama"]}
                    onModelChange={mockOnModelChange}
                    selectedModelId="mistral"
                />
            </ExtensionStateContextProvider>,
        )

        // Check if search term was updated
        expect(modelSearchInput).toHaveValue("mistral")
    })

    it("closes dropdown when Escape key is pressed", () => {
        render(
            <ExtensionStateContextProvider>
                <OllamaModelPicker
                    ollamaModels={["llama2", "mistral", "codellama"]}
                    onModelChange={mockOnModelChange}
                    selectedModelId="llama2"
                />
            </ExtensionStateContextProvider>,
        )

        const modelSearchInput = screen.getByPlaceholderText("Search and select a model...")
        fireEvent.focus(modelSearchInput)

        expect(screen.getByRole("listbox")).toBeVisible()

        fireEvent.keyDown(modelSearchInput, { key: "Escape" })

        expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
        expect(mockOnModelChange).not.toHaveBeenCalled()
    })
})
