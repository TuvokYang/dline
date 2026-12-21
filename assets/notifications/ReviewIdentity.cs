using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

// Windows PowerShell runs a separate listener for each toast. Serialize only the
// first registration and the last release, including across editor windows.
public sealed class ReviewIdentity : IDisposable {
    public const string Id = "Dline.TaskReview";
    private const string Root = @"Software\Classes\AppUserModelId";
    private const string GateName = @"Local\Dline.TaskReview.Gate";
    private const string ActiveName = @"Local\Dline.TaskReview.Active";
    private const int CreatedNewKey = 1;
    private const int ReadAndSetValue = 0x20019 | 0x0002;
    private readonly string icon;
    private EventWaitHandle active;
    private RegistryKey key;

    // CreateSubKey alone cannot tell us whether an unrelated key won a race.
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int RegCreateKeyEx(SafeRegistryHandle parent, string name, int reserved,
        string keyClass, RegistryOptions options, int access, IntPtr attributes,
        out SafeRegistryHandle result, out int disposition);

    public ReviewIdentity(string iconPath) {
        icon = iconPath;
        Locked(delegate {
            bool first;
            active = new EventWaitHandle(false, EventResetMode.ManualReset, ActiveName, out first);
            try {
                if (first) {
                    Create();
                    active.Set();
                } else {
                    if (!active.WaitOne(0)) throw new InvalidOperationException("Notification identity not ready");
                    key = Registry.CurrentUser.OpenSubKey(Root + "\\" + Id);
                    if (!Matches()) throw new InvalidOperationException("Notification identity mismatch");
                }
            } catch {
                if (key != null) key.Dispose();
                active.Dispose();
                throw;
            }
        });
    }

    private void Create() {
        using (var parent = Registry.CurrentUser.OpenSubKey(Root, true)) {
            if (parent == null) throw new InvalidOperationException("Missing notification registry root");
            SafeRegistryHandle handle;
            int disposition;
            int error = RegCreateKeyEx(parent.Handle, Id, 0, null, RegistryOptions.Volatile,
                ReadAndSetValue, IntPtr.Zero, out handle, out disposition);
            if (error != 0) throw new Win32Exception(error);
            if (disposition != CreatedNewKey) {
                handle.Dispose();
                throw new InvalidOperationException("Notification identity already exists");
            }
            try {
                key = RegistryKey.FromHandle(handle);
                key.SetValue("DisplayName", "Dline", RegistryValueKind.String);
                key.SetValue("IconUri", icon, RegistryValueKind.String);
            } catch {
                handle.Dispose();
                parent.DeleteSubKey(Id, false);
                throw;
            }
        }
    }

    private bool Matches() {
        return key != null && key.SubKeyCount == 0 && key.ValueCount == 2 &&
            Object.Equals(key.GetValue("DisplayName", null, RegistryValueOptions.DoNotExpandEnvironmentNames), "Dline") &&
            Object.Equals(key.GetValue("IconUri", null, RegistryValueOptions.DoNotExpandEnvironmentNames), icon);
    }

    public void Dispose() {
        Locked(delegate {
            if (active == null) return;
            active.Dispose();
            active = null;
            using (key) {
                EventWaitHandle another;
                if (EventWaitHandle.TryOpenExisting(ActiveName, out another)) {
                    another.Dispose();
                    return;
                }
                // Do not remove an identity changed or replaced while a toast was visible.
                if (Matches()) Registry.CurrentUser.DeleteSubKey(Root + "\\" + Id, false);
            }
        });
    }

    private static void Locked(Action action) {
        using (var gate = new Mutex(false, GateName)) {
            try {
                if (!gate.WaitOne(1500)) throw new TimeoutException("Notification identity busy");
            } catch (AbandonedMutexException) {
                // The caller owns the abandoned mutex. Create still requires a fresh registry key.
            }
            try { action(); } finally { gate.ReleaseMutex(); }
        }
    }
}
