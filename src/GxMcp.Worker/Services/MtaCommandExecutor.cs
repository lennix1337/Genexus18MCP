using System;
using System.Collections.Concurrent;
using System.Threading;
using GxMcp.Worker.Helpers;

namespace GxMcp.Worker.Services
{
    /// <summary>
    /// Bounded MTA dispatch for commands that do not touch the SDK. Admission is
    /// bounded independently from execution so a burst cannot create an unbounded
    /// number of ThreadPool tasks. Health and cancellation work is prioritized.
    /// </summary>
    internal sealed class MtaCommandExecutor : IDisposable
    {
        private readonly ConcurrentQueue<WorkItem> _priority = new ConcurrentQueue<WorkItem>();
        private readonly ConcurrentQueue<WorkItem> _normal = new ConcurrentQueue<WorkItem>();
        private readonly ConcurrentQueue<WorkItem> _browser = new ConcurrentQueue<WorkItem>();
        private readonly SemaphoreSlim _queueSlots;
        private readonly SemaphoreSlim _browserSlots;
        private readonly AutoResetEvent _signal = new AutoResetEvent(false);
        private readonly Thread[] _workers;
        private readonly object _admissionGate = new object();
        private int _stopping;
        private int _active;

        public MtaCommandExecutor(int maxConcurrency, int queueCapacity = 256, int browserConcurrency = 0)
        {
            if (maxConcurrency < 1) throw new ArgumentOutOfRangeException(nameof(maxConcurrency));
            if (queueCapacity < 1) throw new ArgumentOutOfRangeException(nameof(queueCapacity));
            Capacity = maxConcurrency;
            BrowserConcurrency = ResolveBrowserConcurrency(maxConcurrency, browserConcurrency);
            _queueSlots = new SemaphoreSlim(queueCapacity, queueCapacity);
            _browserSlots = new SemaphoreSlim(BrowserConcurrency, BrowserConcurrency);
            _workers = new Thread[maxConcurrency];
            for (int i = 0; i < _workers.Length; i++)
            {
                _workers[i] = new Thread(WorkerLoop)
                {
                    IsBackground = true,
                    Name = "MtaCommandWorker-" + (i + 1),
                    Priority = ThreadPriority.Normal
                };
                if (Environment.OSVersion.Platform == PlatformID.Win32NT)
                    _workers[i].SetApartmentState(ApartmentState.MTA);
                _workers[i].Start();
            }
        }

        public int Capacity { get; }
        public int BrowserConcurrency { get; }
        public int ActiveCount => Volatile.Read(ref _active);

        internal static int ResolveBrowserConcurrency(int maxConcurrency, int requested)
        {
            // Keep browser work strictly below MTA capacity whenever capacity > 1 so a burst
            // of long browser runs can never starve ping/health/control-Cancel on MTA.
            int cap = maxConcurrency > 1 ? maxConcurrency - 1 : 1;
            int target = requested > 0 ? requested : Math.Min(4, cap);
            return Math.Max(1, Math.Min(target, cap));
        }

        public bool TrySubmit(Action work, bool highPriority = false,
            CancellationToken cancellationToken = default(CancellationToken),
            bool isBrowser = false)
        {
            if (work == null) return false;
            lock (_admissionGate)
            {
                if (Volatile.Read(ref _stopping) != 0 || !_queueSlots.Wait(0)) return false;
                var item = new WorkItem(work, cancellationToken, isBrowser && !highPriority);
                if (highPriority) _priority.Enqueue(item);
                else if (item.IsBrowser) _browser.Enqueue(item);
                else _normal.Enqueue(item);
                _signal.Set();
                return true;
            }
        }

        private void WorkerLoop()
        {
            while (true)
            {
                if (!TryTake(out var item))
                {
                    if (Volatile.Read(ref _stopping) != 0 && QueuesEmpty()) return;
                    _signal.WaitOne(100);
                    continue;
                }

                _queueSlots.Release();
                if (HasEligibleWork()) _signal.Set();
                if (item.CancellationToken.IsCancellationRequested)
                {
                    if (item.IsBrowser) ReleaseBrowserSlot();
                    continue;
                }

                Interlocked.Increment(ref _active);
                try { item.Work(); }
                catch (Exception ex) { Logger.Error("MTA Command Error: " + ex.Message); }
                finally
                {
                    Interlocked.Decrement(ref _active);
                    if (item.IsBrowser) ReleaseBrowserSlot();
                }
            }
        }

        private void ReleaseBrowserSlot()
        {
            try { _browserSlots.Release(); }
            catch (ObjectDisposedException) { }
            if (!_browser.IsEmpty)
            {
                try { _signal.Set(); }
                catch (ObjectDisposedException) { }
            }
        }

        private bool TryTake(out WorkItem item)
        {
            if (_priority.TryDequeue(out item)) return true;
            if (_normal.TryDequeue(out item)) return true;
            if (!_browser.IsEmpty && _browserSlots.Wait(0))
            {
                if (_browser.TryDequeue(out item)) return true;
                try { _browserSlots.Release(); }
                catch (ObjectDisposedException) { }
            }
            item = null;
            return false;
        }

        private bool HasEligibleWork()
            => !_priority.IsEmpty || !_normal.IsEmpty || (!_browser.IsEmpty && _browserSlots.CurrentCount > 0);

        private bool QueuesEmpty() => _priority.IsEmpty && _normal.IsEmpty && _browser.IsEmpty;

        public void Dispose()
        {
            lock (_admissionGate)
            {
                if (Interlocked.Exchange(ref _stopping, 1) != 0) return;
            }
            _signal.Set();
            foreach (var worker in _workers)
            {
                if (worker != Thread.CurrentThread) worker.Join();
            }
            _queueSlots.Dispose();
            _browserSlots.Dispose();
            _signal.Dispose();
        }

        private sealed class WorkItem
        {
            public WorkItem(Action work, CancellationToken cancellationToken, bool isBrowser)
            {
                Work = work;
                CancellationToken = cancellationToken;
                IsBrowser = isBrowser;
            }

            public Action Work { get; }
            public CancellationToken CancellationToken { get; }
            public bool IsBrowser { get; }
        }
    }
}
