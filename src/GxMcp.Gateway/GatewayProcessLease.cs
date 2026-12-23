using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using GxMcp.Common.SharedHost;
using Newtonsoft.Json;

namespace GxMcp.Gateway
{
    internal static class GatewayProcessLease
    {
        internal static readonly TimeSpan LeaseStaleAfter = TimeSpan.FromSeconds(45);

        // A live master must refresh its lease well within LeaseStaleAfter. If a
        // master's lease is allowed to age past LeaseStaleAfter, a newly-spawned
        // gateway treats the (still-alive) master as dead, re-registers itself,
        // fails to bind the HTTP port the master already holds, and kills the
        // master during port recovery — which the client sees as an intermittent
        // "Transport closed". Keep this at ~1/3 of LeaseStaleAfter so a beat (or
        // two) can be missed without ever crossing the stale threshold.
        internal static readonly TimeSpan LeaseHeartbeatInterval = TimeSpan.FromSeconds(15);

        private const string LeaseFolderName = "GenexusMCP\\gateway-leases";

        internal static string BuildInstanceKey(Configuration config)
        {
            string kbPath = NormalizePath(config.Environment?.KBPath);
            string programDir = NormalizePath(config.GeneXus?.InstallationPath);
            string shadowPath = NormalizePath(
                config.Environment?.GX_SHADOW_PATH ??
                (string.IsNullOrWhiteSpace(kbPath) ? string.Empty : Path.Combine(kbPath, ".gx_mirror"))
            );
            int port = config.Server?.HttpPort ?? 0;

            return $"port={port}|kb={kbPath}|program={programDir}|shadow={shadowPath}";
        }

        internal static string GetLeasePath(string instanceKey)
        {
            string hash = ComputeHash(instanceKey);
            return Path.Combine(GetLeaseDirectory(), $"{hash}.json");
        }

        internal static LeaseRegistrationResult TryRegisterCurrentProcess(Configuration config)
        {
            return TryRegisterInternal(config, false);
        }

        internal static LeaseRegistrationResult ForceRegisterCurrentProcess(Configuration config)
        {
            return TryRegisterInternal(config, true);
        }

        private static LeaseRegistrationResult TryRegisterInternal(Configuration config, bool force)
        {
            string instanceKey = BuildInstanceKey(config);
            string leasePath = GetLeasePath(instanceKey);
            using var mutex = CreateMutex(instanceKey);

            if (!TryEnterMutex(mutex))
            {
                return LeaseRegistrationResult.Blocked(instanceKey, leasePath, null, "lease_mutex_timeout");
            }

            try
            {
                var existing = TryReadLeaseFile(leasePath);
                if (!force && existing != null && existing.ProcessId != Environment.ProcessId && IsLeaseActive(existing))
                {
                    return LeaseRegistrationResult.Duplicate(instanceKey, leasePath, existing);
                }

                var portConflict = !force ? FindActiveLeaseForPort(config.Server?.HttpPort ?? 0, Environment.ProcessId, leasePath) : null;
                if (portConflict != null)
                {
                    Program.Log($"[Gateway] duplicate_instance_prevented existingPid={portConflict.ProcessId} port={portConflict.HttpPort} existingKey={portConflict.InstanceKey}");
                    return LeaseRegistrationResult.Duplicate(instanceKey, leasePath, portConflict);
                }

                if (existing != null && existing.ProcessId != Environment.ProcessId)
                {
                    Program.Log($"[Gateway] lease_recovered key={instanceKey} previousPid={existing.ProcessId} forced={force}");
                }

                DeleteLeasesOwnedByCurrentProcessExcept(leasePath);
                var current = CreateLeaseRecord(config, instanceKey);
                WriteLeaseFile(leasePath, current);
                return LeaseRegistrationResult.Registered(instanceKey, leasePath, current);
            }
            finally
            {
                ReleaseMutex(mutex);
            }
        }

        internal static void RefreshCurrentProcess(Configuration config)
        {
            string instanceKey = BuildInstanceKey(config);
            string leasePath = GetLeasePath(instanceKey);
            using var mutex = CreateMutex(instanceKey);
            if (!TryEnterMutex(mutex)) return;

            try
            {
                DeleteLeasesOwnedByCurrentProcessExcept(leasePath);
                var current = TryReadLeaseFile(leasePath);
                if (current == null || current.ProcessId != Environment.ProcessId)
                {
                    current = CreateLeaseRecord(config, instanceKey);
                }
                else
                {
                    // The record on disk may come from an earlier process that had this PID. Its start time
                    // would make other gateways treat this live master as dead, so always publish our own.
                    current.ProcessStartTimeUtcTicks = GetCurrentProcessStartTimeUtcTicks();
                    current.UpdatedUtc = DateTime.UtcNow;
                }

                WriteLeaseFile(leasePath, current);
            }
            finally
            {
                ReleaseMutex(mutex);
            }
        }

        internal static void ReleaseCurrentProcess(Configuration config)
        {
            try
            {
                foreach (var leasePath in Directory.GetFiles(GetLeaseDirectory(), "*.json"))
                {
                    var current = TryReadLeaseFile(leasePath);
                    if (current != null && current.ProcessId == Environment.ProcessId && File.Exists(leasePath))
                    {
                        File.Delete(leasePath);
                    }
                }
            }
            catch (Exception ex)
            {
                Program.Log($"[Gateway] Failed to release lease: {ex.Message}");
            }
        }

        internal static GatewayLeaseRecord? TryReadLease(Configuration config)
        {
            return TryReadLeaseFile(GetLeasePath(BuildInstanceKey(config)));
        }

        internal static bool IsLeaseActive(GatewayLeaseRecord lease)
        {
            if ((DateTime.UtcNow - lease.UpdatedUtc) > LeaseStaleAfter)
            {
                return false;
            }

            return IsProcessAlive(lease.ProcessId) && IsRecordedProcess(lease);
        }

        // Windows reuses PIDs quickly, so a live PID alone does not prove that the gateway which wrote the
        // lease is still running: the start time has to match too. A lease without a start time (written by an
        // older version) and a live process whose start time cannot be read keep the PID-only answer, because
        // taking over from a live master is worse than waiting for the lease to go stale.
        private static bool IsRecordedProcess(GatewayLeaseRecord lease)
        {
            if (lease.ProcessStartTimeUtcTicks <= 0) return true;

            var probe = new ProcessIdentity().Probe(lease.ProcessId);
            return probe.Status switch
            {
                ProcessProbeStatus.NotRunning => false,
                ProcessProbeStatus.Running =>
                    SharedHostRecordClassifier.SameMillisecond(lease.ProcessStartTimeUtcTicks, probe.StartTimeUtcTicks),
                _ => true
            };
        }

        // Zero when unreadable, which other gateways handle as a lease without a start time.
        private static long GetCurrentProcessStartTimeUtcTicks() =>
            new ProcessIdentity().Probe(Environment.ProcessId).StartTimeUtcTicks;

        internal static bool IsProcessAlive(int processId)
        {
            if (processId <= 0) return false;

            try
            {
                using var process = Process.GetProcessById(processId);
                return !process.HasExited;
            }
            catch
            {
                return false;
            }
        }

        private static GatewayLeaseRecord CreateLeaseRecord(Configuration config, string instanceKey)
        {
            string kbPath = NormalizePath(config.Environment?.KBPath);
            string programDir = NormalizePath(config.GeneXus?.InstallationPath);
            string shadowPath = NormalizePath(
                config.Environment?.GX_SHADOW_PATH ??
                (string.IsNullOrWhiteSpace(kbPath) ? string.Empty : Path.Combine(kbPath, ".gx_mirror"))
            );

            return new GatewayLeaseRecord
            {
                InstanceKey = instanceKey,
                ProcessId = Environment.ProcessId,
                ProcessStartTimeUtcTicks = GetCurrentProcessStartTimeUtcTicks(),
                HttpPort = config.Server?.HttpPort ?? 0,
                KBPath = kbPath,
                ProgramDir = programDir,
                ShadowPath = shadowPath,
                UpdatedUtc = DateTime.UtcNow
            };
        }

        private static string GetLeaseDirectory()
        {
            string root = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                LeaseFolderName
            );
            Directory.CreateDirectory(root);
            return root;
        }

        private static string NormalizePath(string? path)
        {
            if (string.IsNullOrWhiteSpace(path)) return string.Empty;

            try
            {
                return Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToLowerInvariant();
            }
            catch
            {
                return path.Trim().TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToLowerInvariant();
            }
        }

        private static string ComputeHash(string value)
        {
            using var sha = SHA256.Create();
            byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(value));
            var builder = new StringBuilder(bytes.Length * 2);
            foreach (byte valueByte in bytes)
            {
                builder.Append(valueByte.ToString("x2"));
            }

            return builder.ToString();
        }

        private static GatewayLeaseRecord? TryReadLeaseFile(string leasePath)
        {
            try
            {
                if (!File.Exists(leasePath)) return null;
                string json = File.ReadAllText(leasePath, Encoding.UTF8);
                return JsonConvert.DeserializeObject<GatewayLeaseRecord>(json);
            }
            catch
            {
                return null;
            }
        }

        private static void WriteLeaseFile(string leasePath, GatewayLeaseRecord record)
        {
            string json = JsonConvert.SerializeObject(record, Formatting.Indented);
            // Atomic publish: write to a unique temp file on the same volume, then rename over
            // the target. A plain File.WriteAllText is NOT atomic — a gateway starting
            // concurrently could read a half-written (or momentarily empty) lease, conclude
            // "no active master", and register a second master (startup split-brain). A rename
            // is atomic on NTFS, so a reader always sees either the old lease or the complete
            // new one, never a partial.
            string tmp = leasePath + ".tmp." + Guid.NewGuid().ToString("N");
            try
            {
                File.WriteAllText(tmp, json, Encoding.UTF8);
                if (File.Exists(leasePath))
                    File.Replace(tmp, leasePath, null);
                else
                    File.Move(tmp, leasePath);
            }
            finally
            {
                try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
            }
        }

        private static GatewayLeaseRecord? FindActiveLeaseForPort(int httpPort, int currentProcessId, string currentLeasePath)
        {
            if (httpPort <= 0)
            {
                return null;
            }

            try
            {
                foreach (var leasePath in Directory.GetFiles(GetLeaseDirectory(), "*.json"))
                {
                    if (string.Equals(leasePath, currentLeasePath, StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    var lease = TryReadLeaseFile(leasePath);
                    if (lease == null || lease.ProcessId == currentProcessId)
                    {
                        continue;
                    }

                    if (lease.HttpPort != httpPort)
                    {
                        continue;
                    }

                    if (IsLeaseActive(lease))
                    {
                        return lease;
                    }

                    TryDeleteLease(leasePath, lease.ProcessId);
                }
            }
            catch
            {
            }

            return null;
        }

        private static void DeleteLeasesOwnedByCurrentProcessExcept(string keepLeasePath)
        {
            try
            {
                foreach (var leasePath in Directory.GetFiles(GetLeaseDirectory(), "*.json"))
                {
                    if (string.Equals(leasePath, keepLeasePath, StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    var lease = TryReadLeaseFile(leasePath);
                    if (lease != null && lease.ProcessId == Environment.ProcessId)
                    {
                        TryDeleteLease(leasePath, lease.ProcessId);
                    }
                }
            }
            catch
            {
            }
        }

        private static void TryDeleteLease(string leasePath, int processId)
        {
            try
            {
                if (File.Exists(leasePath))
                {
                    File.Delete(leasePath);
                    Program.Log($"[Gateway] lease_recovered pid={processId} path={leasePath}");
                }
            }
            catch
            {
            }
        }

        private static System.Threading.Mutex CreateMutex(string instanceKey)
        {
            string hash = ComputeHash(instanceKey);
            return new System.Threading.Mutex(false, $"Local\\GenexusMcpGatewayLease_{hash}");
        }

        private static bool TryEnterMutex(System.Threading.Mutex mutex)
        {
            try
            {
                return mutex.WaitOne(TimeSpan.FromSeconds(5));
            }
            catch (AbandonedMutexException)
            {
                return true;
            }
        }

        private static void ReleaseMutex(System.Threading.Mutex mutex)
        {
            try
            {
                mutex.ReleaseMutex();
            }
            catch
            {
            }
        }
    }

    internal sealed class GatewayLeaseRecord
    {
        [JsonProperty("instanceKey")]
        public string InstanceKey { get; set; } = string.Empty;

        [JsonProperty("processId")]
        public int ProcessId { get; set; }

        // Zero in leases written before this field existed: those are still judged by PID alone.
        [JsonProperty("processStartTimeUtcTicks")]
        public long ProcessStartTimeUtcTicks { get; set; }

        [JsonProperty("httpPort")]
        public int HttpPort { get; set; }

        [JsonProperty("kbPath")]
        public string KBPath { get; set; } = string.Empty;

        [JsonProperty("programDir")]
        public string ProgramDir { get; set; } = string.Empty;

        [JsonProperty("shadowPath")]
        public string ShadowPath { get; set; } = string.Empty;

        [JsonProperty("updatedUtc")]
        public DateTime UpdatedUtc { get; set; }
    }

    internal sealed class LeaseRegistrationResult
    {
        public bool Success { get; private set; }
        public bool IsDuplicate { get; private set; }
        public string InstanceKey { get; private set; } = string.Empty;
        public string LeasePath { get; private set; } = string.Empty;
        public GatewayLeaseRecord? Lease { get; private set; }
        public string FailureReason { get; private set; } = string.Empty;

        public static LeaseRegistrationResult Registered(string instanceKey, string leasePath, GatewayLeaseRecord lease) => new LeaseRegistrationResult
        {
            Success = true,
            InstanceKey = instanceKey,
            LeasePath = leasePath,
            Lease = lease
        };

        public static LeaseRegistrationResult Duplicate(string instanceKey, string leasePath, GatewayLeaseRecord lease) => new LeaseRegistrationResult
        {
            Success = false,
            IsDuplicate = true,
            InstanceKey = instanceKey,
            LeasePath = leasePath,
            Lease = lease,
            FailureReason = "duplicate_instance"
        };

        public static LeaseRegistrationResult Blocked(string instanceKey, string leasePath, GatewayLeaseRecord? lease, string failureReason) => new LeaseRegistrationResult
        {
            Success = false,
            IsDuplicate = false,
            InstanceKey = instanceKey,
            LeasePath = leasePath,
            Lease = lease,
            FailureReason = failureReason
        };
    }
}
