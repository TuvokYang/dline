import type { UiLanguage } from "@shared/UiLanguage"

const english = {
    controls: {
        versionLabel: "Version",
        fileLabel: "Files",
        draft: "Draft",
        save: "Save",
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
        save: "Save new version",
        derive: "Derive from this version",
        continueVersion: "Reference version in chat draft",
    },
    unavailable: "Can't run this preview yet. You can still view the source.",
    idle: "Run to preview this saved version.",
    entryMissing: "Can't run: index.html is missing.",
    mediaFailed: "Can't display the saved media. Check the file format and encoding.",
    resourceMissing: "Can't run: check the saved JavaScript and CSS references.",
    readOnly: "Read-only preview.",
    otherDraft: "Open the working copy to edit or save it. This version shows saved source only.",
    continued: "Version reference added to the chat draft.",
    requestFailed: (code: string) => `Preview request could not be completed (${code}).`,
}

const chinese: typeof english = {
    controls: {
        versionLabel: "版本",
        fileLabel: "文件",
        draft: "草稿",
        save: "保存",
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
        save: "保存新版本",
        derive: "从此版本派生",
        continueVersion: "引用到聊天草稿",
    },
    unavailable: "暂不能运行，可查看源码。",
    idle: "点击运行预览已保存版本。",
    entryMissing: "缺少 index.html，无法运行。",
    mediaFailed: "无法显示已保存的媒体，请检查文件格式和编码。",
    resourceMissing: "无法运行，请检查已保存的 JavaScript 和 CSS 引用。",
    readOnly: "只读预览。",
    otherDraft: "此版本仅显示已保存的源码。请打开工作副本以编辑或保存。",
    continued: "已将版本引用加入聊天草稿。",
    requestFailed: (code) => `无法完成预览请求（${code}）。`,
}

export function previewLabels(language: UiLanguage): typeof english {
    return language === "zh-CN" ? chinese : english
}
