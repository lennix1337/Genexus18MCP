using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;

namespace GxMcp.Gateway
{
    public interface IWorkerSupervisor
    {
        Task<WorkerProcess> AcquireAsync(KbHandle handle, CancellationToken ct);
        WorkerProcess? TryGet(string alias);
        bool IsSpawning(string alias);
        bool IsAtCapacity();
        IReadOnlyList<KbHandle> ListOpen();
        IReadOnlyList<KbHandle> ListKnown();
        IReadOnlyList<KbPoolStatus> Snapshot();
        Task<WorkerProcess> DrainAndReplaceAsync(KbHandle handle, int drainTimeoutMs, CancellationToken ct, Func<WorkerProcess?, Task>? afterDrainBeforeSpawn = null);
        bool RecycleStalledWorker(string alias);
        void StopAll(WorkerStopReason reason = WorkerStopReason.GatewayShutdown);
        void DropLiveEntry(string alias);
        void RegisterKnown(KbHandle handle);
        event Action<string, JObject>? OnRpcResponse;
        event Action<KbHandle, WorkerStopReason>? OnWorkerExited;
    }
}
