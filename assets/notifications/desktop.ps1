# Receive only data on stdin. Never interpolate a question, option or command into PowerShell code.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$stage = 'input'
$shown = $false
$handled = $false
$identity = $null
try {
    $payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())) | ConvertFrom-Json
    $stage = 'winrt'
    [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    [void][Windows.UI.Notifications.ToastActivatedEventArgs, Windows.UI.Notifications, ContentType = WindowsRuntime]
    [void][Windows.Foundation.Collections.ValueSet, Windows.Foundation, ContentType = WindowsRuntime]
    [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
    $document = New-Object Windows.Data.Xml.Dom.XmlDocument
    $document.LoadXml($payload.xml)
    $toast = [Windows.UI.Notifications.ToastNotification]::new($document)
    $toast.Tag = $payload.tag
    $toast.Group = 'DlineReview'
    $expires = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$payload.deadline)
    if (!$toast.Tag -or $expires -gt [DateTimeOffset]::UtcNow.AddMinutes(15)) { throw 'Invalid tag or lifetime' }
    # WinRT callbacks have no PowerShell runspace. Hand their arguments to the main thread.
    $stage = 'subscribe'
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
public static class DlineToastEvents {
    public static readonly BlockingCollection<Tuple<string, object>> Events = new BlockingCollection<Tuple<string, object>>();
    public static System.Threading.Tasks.Task<string> ReadStop() {
        return System.Threading.Tasks.Task.Run(() => Console.ReadLine());
    }
    public static string Input(object input, string key) {
        object value;
        return input != null && ((IDictionary<string, object>)input).TryGetValue(key, out value) ? (string)value : null;
    }
    public static void Activated(object sender, object args) { Events.Add(Tuple.Create("activated", args)); }
    public static void Failed(object sender, object args) { Events.Add(Tuple.Create("failed", args)); }
    public static void Dismissed(object sender, object args) { Events.Add(Tuple.Create("dismissed", args)); }
}
'@
    $stop = [DlineToastEvents]::ReadStop()
    $handlers = @{}
    foreach ($name in 'Activated', 'Failed', 'Dismissed') {
        $type = $toast.GetType().GetEvent($name).EventHandlerType
        $handlers[$name] = [Delegate]::CreateDelegate($type, [DlineToastEvents].GetMethod($name))
        $null = $toast.('add_' + $name)($handlers[$name])
    }
    $stage = 'show'
    if ($stop.IsCompleted -or [DateTimeOffset]::UtcNow -ge $expires) {
        [Console]::WriteLine('{"kind":"withdrawn"}')
        return
    }
    $stage = 'identity'
    Add-Type -Path (Join-Path $PSScriptRoot 'ReviewIdentity.cs')
    $icon = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\icons\icon.png')).Path
    $identity = [ReviewIdentity]::new($icon)
    $ApplicationId = [ReviewIdentity]::Id
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($ApplicationId)
    if ($stop.IsCompleted -or [DateTimeOffset]::UtcNow -ge $expires) {
        [Console]::WriteLine('{"kind":"withdrawn"}')
        return
    }
    $stage = 'show'
    $toast.ExpirationTime = $expires
    $notifier.Show($toast)
    $shown = $true
    [Console]::WriteLine('{"kind":"submitted"}')
    $stage = 'receive'
    $receipt = $null
    $historyChecks = if ($payload.confirmHistory -eq $true) { 5 } else { 0 }
    while ([DateTimeOffset]::UtcNow -lt $expires -and !$stop.IsCompleted) {
        if ([DlineToastEvents]::Events.TryTake([ref]$receipt, 200)) {
            $detail = $receipt.Item2
            if ($receipt.Item1 -eq 'activated') {
                $stage = 'reply'
                $action = [string]$detail.Arguments
                $result = @{ kind = 'activated'; action = $action; text = '' }
                if ($action -in 'approve', 'reject', 'reply') {
                    $inputs = $detail.UserInput
                    if ($null -eq $inputs) { throw 'Missing notification inputs' }
                    $result.text = [string][DlineToastEvents]::Input($inputs, 'note')
                    $choice = [DlineToastEvents]::Input($inputs, 'choice')
                    if ($null -ne $choice) { $result.choice = $choice }
                    $mode = [DlineToastEvents]::Input($inputs, 'replyMode')
                    if ($null -ne $mode) { $result.replyMode = $mode }
                }
                [Console]::WriteLine(($result | ConvertTo-Json -Compress))
                $handled = $true
                break
            }
            if ($receipt.Item1 -eq 'failed') { $stage = 'display'; throw $detail.ErrorCode }
            # A timed-out banner may still be activated from Notification Center.
            if ([string]$detail.Reason -ne 'TimedOut') {
                [Console]::WriteLine('{"kind":"dismissed"}')
                $handled = $true
                break
            }
        }
        if ($historyChecks -gt 0) {
            $historyChecks--
            $items = [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory($ApplicationId)
            if (@($items | Where-Object { $_.Tag -eq $toast.Tag -and $_.Group -eq $toast.Group }).Count -gt 0) {
                [Console]::WriteLine('{"kind":"stored"}')
                $historyChecks = 0
            }
        }
    }
    if (!$handled) {
        [Console]::WriteLine('{"kind":"withdrawn"}')
    }
    [GC]::KeepAlive($handlers)
} catch {
    [Console]::WriteLine((@{ kind = 'failed'; stage = $stage; code = $_.Exception.HResult } | ConvertTo-Json -Compress))
    exit 1
} finally {
    try {
        if ($shown -and !$handled) {
            try { $notifier.Hide($toast) } finally {
                [Windows.UI.Notifications.ToastNotificationManager]::History.Remove($toast.Tag, $toast.Group, $ApplicationId)
            }
        }
    } finally {
        if ($null -ne $identity) { $identity.Dispose() }
    }
}
