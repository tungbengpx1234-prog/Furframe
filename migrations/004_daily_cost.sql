update waiting_pets
set daily_cost_cents = 50,
    goal_cents = 1500
where is_demo = 1;
