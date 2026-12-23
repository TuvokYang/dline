import type { UiLanguage } from "@shared/UiLanguage"

const english = {
    controls: {
        versionLabel: "Version",
        fileLabel: "Files",
        draft: "Draft",
        save: "Save",
        publish: "New version",
        derive: "Derive",
        sourceView: "Source",
        previewView: "Preview",
        splitView: "Split",
        desktop: "Desktop",
        mobile: "Mobile",
        run: "Run",
        stop: "Stop",
    },
    hints: {
        draft: "Open draft",
        save: "Save selected file",
        publish: "Create a new preview version",
        derive: "Derive from this version",
        continueVersion: "Reference version in chat draft",
    },
    unavailable: "Can't run this preview yet. You can still view the source.",
    idle: "Run to preview this saved version.",
    entryMissing: "Can't run: index.html is missing.",
    mediaFailed: "Can't display the saved media. Check the file format and encoding.",
    resourceMissing: "Can't run: check the saved JavaScript and CSS references.",
    readOnly: "Read-only preview.",
    otherDraft: "Open the draft to edit it. Save exports the selected file from this version.",
    fileSaved: "File saved to",
    saveCancelled: "File save cancelled.",
    saveFailed: "Could not save the file. Check its contents and destination, then try again.",
    continued: "Version reference added to the chat draft.",
    requestFailed: (code: string) => `Preview request could not be completed (${code}).`,
}

const chinese: typeof english = {
    controls: {
        versionLabel: "版本",
        fileLabel: "文件",
        draft: "草稿",
        save: "保存",
        publish: "新建版本",
        derive: "派生",
        sourceView: "源码",
        previewView: "预览",
        splitView: "分屏",
        desktop: "桌面",
        mobile: "移动端",
        run: "运行",
        stop: "停止",
    },
    hints: {
        draft: "打开草稿",
        save: "保存当前文件",
        publish: "新建预览版本",
        derive: "从此版本派生",
        continueVersion: "引用到聊天草稿",
    },
    unavailable: "暂不能运行，可查看源码。",
    idle: "点击运行预览已保存版本。",
    entryMissing: "缺少 index.html，无法运行。",
    mediaFailed: "无法显示已保存的媒体，请检查文件格式和编码。",
    resourceMissing: "无法运行，请检查已保存的 JavaScript 和 CSS 引用。",
    readOnly: "只读预览。",
    otherDraft: "打开草稿后可编辑。点击保存会导出当前版本选中的文件。",
    fileSaved: "文件已保存至",
    saveCancelled: "已取消保存文件。",
    saveFailed: "无法保存文件，请检查文件内容和保存位置后重试。",
    continued: "已将版本引用加入聊天草稿。",
    requestFailed: (code) => `无法完成预览请求（${code}）。`,
}

export function previewLabels(language: UiLanguage): typeof english {
    return language === "zh-CN" ? chinese : english
}
